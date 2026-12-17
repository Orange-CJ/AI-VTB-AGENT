import asyncio
import json
import os
import sys
from pathlib import Path

import aiohttp


INIT = 1
ROOM_INIT = 3
DEL_ROOM = 4
TEXT = 50
GIFT = 51
MEMBER = 52
SUPER_CHAT = 53
DEL_SUPER_CHAT = 54
AUTH_CODE_ROOM = 2
MAX_OUTBOUND_FRAME_BYTES = 8192


def event_from_command(command, data):
    # BliveChat v1.10.4 sends compact arrays for text and objects for other events.
    if command == TEXT:
        if not isinstance(data, list) or len(data) < 18 or (len(data) > 18 and data[18]):
            return None
        return {'id': data[11], 'open_id': data[16], 'nickname': data[2], 'kind': 'chat', 'text': data[4]}
    if not isinstance(data, dict):
        return None
    if command == DEL_SUPER_CHAT:
        raw_ids = data.get('ids')
        if not isinstance(raw_ids, list):
            return None
        ids = [str(item) for item in raw_ids if item is not None and str(item)]
        return {'kind': 'sc_del', 'ids': ids} if ids else None
    msg_id = data.get('id')
    common = {
        'id': str(msg_id) if msg_id is not None else None,
        'open_id': data.get('uid'),
        'nickname': data.get('authorName'),
    }
    if command == GIFT:
        # BliveChat already separates gold from free coins for authorized rooms.
        return {
            **common, 'kind': 'gift', 'giftName': data.get('giftName'), 'count': data.get('num'),
            'totalCoin': data.get('totalCoin', 0), 'totalFreeCoin': data.get('totalFreeCoin', 0),
        }
    if command == SUPER_CHAT:
        content = data.get('content')
        return {
            **common,
            'kind': 'sc',
            'price': data.get('price'),
            'text': content if isinstance(content, str) else '',
        }
    return {**common, 'kind': 'guard', 'level': data.get('privilegeType')}


async def watch_delivery(target, source):
    async for _ in target:
        pass
    await source.close()


async def send_frame(target, frame):
    payload = json.dumps(frame, ensure_ascii=True)
    size = len(payload)
    if size > MAX_OUTBOUND_FRAME_BYTES:
        raw = frame.get('raw')
        if raw and raw.get('kind') == 'sc_del' and len(raw['ids']) > 1:
            ids = raw['ids']
            middle = len(ids) // 2
            for part in (ids[:middle], ids[middle:]):
                await send_frame(target, {**frame, 'raw': {**raw, 'ids': part}})
            return
        print(f'Dropped oversized BliveChat frame ({size} bytes)', file=sys.stderr, flush=True)
        return
    await target.send_str(payload)


async def forward(source, target, room):
    ready = False
    async for message in source:
        if message.type != aiohttp.WSMsgType.TEXT:
            continue
        try:
            frame = message.json()
        except ValueError:
            continue
        if not isinstance(frame, dict):
            continue
        command = frame.get('cmd')
        if command is None:
            continue
        if command == INIT:
            print('BliveChat plugin authenticated', flush=True)
            continue
        if command == 0:
            await source.send_json({'cmd': 0, 'data': {}})
            continue
        extra = frame.get('extra')
        if not isinstance(extra, dict):
            continue
        room_key = extra.get('roomKey')
        if not isinstance(room_key, dict) or room_key.get('type') != AUTH_CODE_ROOM:
            continue
        room_id = extra.get('roomId')
        if room_id is None or str(room_id) != room:
            continue
        if command == DEL_ROOM and ready:
            ready = False
            await send_frame(target, {'type': 'room_closed', 'room': room})
        elif command == ROOM_INIT:
            ready = True
            await send_frame(target, {'type': 'room_ready', 'room': room})
            print('Authorized room ready', flush=True)
        elif not extra.get('isFromPlugin') and command in (TEXT, GIFT, MEMBER, SUPER_CHAT, DEL_SUPER_CHAT):
            if not ready:
                ready = True
                await send_frame(target, {'type': 'room_ready', 'room': room})
            raw = event_from_command(command, frame.get('data'))
            if raw is not None:
                await send_frame(target, {'type': 'event', 'room': room, 'raw': raw})


async def relay(config):
    blc_token = os.environ.get('BLC_TOKEN')
    blc_port = os.environ.get('BLC_PORT')
    if not blc_token or not blc_port:
        print('Missing BLC_TOKEN or BLC_PORT; launch via BliveChat plugin host', file=sys.stderr, flush=True)
        raise SystemExit(2)
    headers = {'Authorization': 'Bearer ' + blc_token}
    upstream = 'ws://127.0.0.1:' + blc_port + '/api/plugin/websocket'
    downstream = f'ws://127.0.0.1:{config["port"]}/events'
    delivery_headers = {'Authorization': 'Bearer ' + config['token']}
    room = config['room']
    backoff = 0.5
    timeout = aiohttp.ClientTimeout(total=5, connect=3)
    async with aiohttp.ClientSession(timeout=timeout) as session:
        while True:
            try:
                async with session.ws_connect(downstream, headers=delivery_headers, heartbeat=15) as target:
                    async with session.ws_connect(upstream, headers=headers, heartbeat=15, max_msg_size=65536) as source:
                        connected_at = asyncio.get_running_loop().time()
                        listener = asyncio.create_task(watch_delivery(target, source))
                        try:
                            await forward(source, target, room)
                        finally:
                            if asyncio.get_running_loop().time() - connected_at >= 10:
                                backoff = 0.5
                            listener.cancel()
                            await asyncio.gather(listener, return_exceptions=True)
                        print(f'Connection ended: plugin={source.close_code} input={target.close_code}', flush=True)
            except aiohttp.WSServerHandshakeError as error:
                if error.status in (401, 403):
                    print(f'Relay authentication rejected: HTTP {error.status}', file=sys.stderr, flush=True)
                    raise SystemExit(1)
                print('Relay handshake failed: ' + str(error.status), flush=True)
            except (aiohttp.ClientError, asyncio.TimeoutError, ConnectionError) as error:
                print('Relay connection closed: ' + type(error).__name__, flush=True)
            await asyncio.sleep(backoff)
            backoff = min(5.0, backoff * 2)


if __name__ == '__main__':
    config = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8-sig'))
    print(f'Started isolated bridge PID {os.getpid()}', flush=True)
    asyncio.run(relay(config))
