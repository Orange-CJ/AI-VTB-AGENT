"""Read-only blivedm adapter pinned to 3bf17fe. No chat/send API exists here."""
import asyncio
import json
import logging
import os
import queue
import re
import sys
import threading
import time
from http.cookies import CookieError, SimpleCookie

import aiohttp
import blivedm
from blivedm.clients.ws_base import Operation
from yarl import URL

OUTPUT_LIMIT = 1024
REVOKE_RESERVE = 64
output = queue.Queue(maxsize=OUTPUT_LIMIT + REVOKE_RESERVE)
dropped = 0


def emit(event, *, revoke=False):
    global dropped
    # Only the asyncio loop enqueues. Keep deletes in arrival order with the SC
    # they refer to, even when normal traffic has exhausted its allowance.
    if not revoke and output.qsize() >= OUTPUT_LIMIT:
        dropped += 1
        return
    try:
        output.put_nowait(event)
    except queue.Full:
        dropped += 1
        if revoke:
            logging.warning('Bili SC delete dropped: output reserve exhausted')


def writer(draining, stopped):
    while True:
        try:
            item = output.get(timeout=0.1)
        except queue.Empty:
            if draining.is_set() and output.empty():
                return
            continue
        try:
            # Escape lone surrogates from upstream JSON before writing to strict UTF-8 stdout.
            print(json.dumps(item, ensure_ascii=True), flush=True)
        except OSError:
            stopped.set()
            return


def read_stdin(stopped):
    try:
        for _ in sys.stdin:
            logging.warning('bili worker has no control commands')
            return
    except (OSError, ValueError) as error:
        logging.warning('bili stdin failed: %s', type(error).__name__)
    finally:
        stopped.set()


class Client(blivedm.BLiveClient):
    waiting_since = 0.0

    async def _send_heartbeat(self):
        if self.waiting_since == 0:
            self.waiting_since = time.monotonic()
        emit({'type': 'heartbeatSent', 'ts': time.time() * 1000})
        await super()._send_heartbeat()

    async def _parse_business_message(self, header, body):
        await super()._parse_business_message(header, body)
        if header.operation == Operation.AUTH_REPLY:
            result = json.loads(body)
            if result.get('code') == 0:
                if not self.uid and 'SESSDATA=' in os.environ.get('BILI_COOKIE', ''):
                    logging.warning(
                        'authenticated anonymously (uid=0) despite BILI_COOKIE; SESSDATA may be invalid or expired'
                    )
                emit({'type': 'authenticated', 'ts': time.time() * 1000})

    async def _on_ws_close(self):
        self.waiting_since = 0.0
        emit({'type': 'disconnected', 'ts': time.time() * 1000})
        await super()._on_ws_close()


# Use JS trim whitespace. Python strip also trims control separators and misses the BOM.
_JS_SPACE = r'[\t-\r \xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]'
_SC_ID = re.compile(_JS_SPACE + r'*[A-Za-z0-9_.:-]{1,160}' + _JS_SPACE + '*')


def usable_sc_id(value):
    # Match webScBusinessId after large integers have been converted to strings.
    if isinstance(value, str):
        return _SC_ID.fullmatch(value) is not None
    # JS formats numbers >= 1e21 with an explicit '+' outside the ID alphabet.
    return type(value) in (int, float) and abs(value) < 1e21


class Handler(blivedm.BaseHandler):
    def handle(self, client, command):
        if command.get('cmd') == '_HEARTBEAT':
            client.waiting_since = 0.0
            emit({'type': 'heartbeatReply', 'ts': time.time() * 1000})
            return
        # JS parses JSON numbers as doubles. Preserve large SC keys on both sides of a delete.
        cmd = command.get('cmd')
        kind = cmd.split(':', 1)[0] if isinstance(cmd, str) else ''
        data = command.get('data')
        revoke = False
        if isinstance(data, dict):
            if kind == 'SUPER_CHAT_MESSAGE' and isinstance(data.get('id'), int) and abs(data['id']) >= 2**53:
                command = {**command, 'data': {**data, 'id': str(data['id'])}}
            elif kind == 'SUPER_CHAT_MESSAGE_DELETE' and isinstance(data.get('ids'), list):
                ids = [str(i) if isinstance(i, int) and abs(i) >= 2**53 else i for i in data['ids']]
                command = {**command, 'data': {**data, 'ids': ids}}
                revoke = any(usable_sc_id(i) for i in ids)
        emit({'type': 'raw', 'ts': time.time() * 1000, 'source': 'bilibili', 'raw': command},
             revoke=revoke)


def make_cookie_jar(raw_cookie):
    cookies = SimpleCookie()
    for part in raw_cookie.split(';'):
        key, sep, value = part.strip().partition('=')
        key, value = key.strip(), value.strip()
        if sep and value:
            # Python http.cookies wraps values containing raw ',' in quotes ("..."),
            # which causes Bilibili /x/web-interface/nav to reject SESSDATA with -101.
            try:
                cookies[key] = value.replace(',', '%2C')
            except CookieError:
                logging.warning('Ignoring invalid BILI_COOKIE name')
                continue
            cookies[key]['domain'] = 'bilibili.com'
            cookies[key]['path'] = '/'
            cookies[key]['secure'] = True
    jar = aiohttp.CookieJar()
    jar.update_cookies(cookies, response_url=URL('https://api.bilibili.com/'))
    return jar


async def main(stopped):
    global dropped
    logging.basicConfig(stream=sys.stderr, level=logging.WARNING)
    async with aiohttp.ClientSession(cookie_jar=make_cookie_jar(os.environ.get('BILI_COOKIE', '')),
                                     timeout=aiohttp.ClientTimeout(total=10)) as session:
        client = Client(int(sys.argv[1]), session=session, heartbeat_interval=10)
        client.set_handler(Handler())
        client.set_reconnect_policy(lambda retry, total: min(8.0, 0.25 * 2 ** min(retry, 5)))
        client.start()
        threading.Thread(target=read_stdin, args=(stopped,), daemon=True).start()
        try:
            while client.is_running and not stopped.is_set():
                await asyncio.sleep(0.25)
                if client.waiting_since and time.monotonic() - client.waiting_since > 15:
                    ws = getattr(client, '_websocket', None)
                    if ws is not None and not ws.closed:
                        await ws.close()
                    client.waiting_since = 0.0
                if dropped and output.qsize() < OUTPUT_LIMIT:
                    output.put_nowait({'type': 'dropped', 'count': dropped})
                    dropped = 0
        finally:
            await client.stop_and_close()


if __name__ == '__main__':
    stopped = threading.Event()
    draining = threading.Event()
    thread = threading.Thread(target=writer, args=(draining, stopped), daemon=True)
    thread.start()
    try:
        asyncio.run(main(stopped))
    finally:
        draining.set()
        thread.join(timeout=2)
