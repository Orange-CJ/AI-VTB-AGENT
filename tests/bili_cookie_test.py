import io
import json
import queue
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import brotli
from blivedm.clients.ws_base import HEADER_STRUCT, Operation, ProtoVer
from yarl import URL

from workers import bili
from workers.bili import Handler, make_cookie_jar, read_stdin, writer


class BiliCookieTest(unittest.IsolatedAsyncioTestCase):
    async def test_cookie_is_scoped_to_secure_bilibili_endpoints(self):
        jar = make_cookie_jar('bad name=ignore; SESSDATA = first,second ; buvid3=device-id')
        expected = {'SESSDATA': 'first%2Csecond', 'buvid3': 'device-id'}

        for endpoint in (
            'https://api.bilibili.com/x/web-interface/nav',
            'https://www.bilibili.com/',
            'https://api.live.bilibili.com/room/v1/Room/get_info',
            'wss://broadcastlv.chat.bilibili.com/sub',
        ):
            with self.subTest(endpoint=endpoint):
                self.assertEqual({key: value.value for key, value in jar.filter_cookies(URL(endpoint)).items()}, expected)

        for endpoint in ('http://api.bilibili.com/', 'https://example.org/', 'https://bilibili.com.example.org/'):
            with self.subTest(endpoint=endpoint):
                self.assertFalse(jar.filter_cookies(URL(endpoint)))

        self.assertFalse(make_cookie_jar('').filter_cookies(URL('https://api.bilibili.com/')))


class BiliCompressionTest(unittest.IsolatedAsyncioTestCase):
    async def test_brotli_batch_preserves_sc_and_delete_order(self):
        def packet(body, version=ProtoVer.NORMAL):
            size = HEADER_STRUCT.size
            return HEADER_STRUCT.pack(size + len(body), size, version, Operation.SEND_MSG_REPLY, 1) + body

        key = 2**53 + 1
        message = {'cmd': 'SUPER_CHAT_MESSAGE', 'data': {'id': key}}
        delete = {'cmd': 'SUPER_CHAT_MESSAGE_DELETE', 'data': {'ids': [key]}}
        batch = b''.join(packet(json.dumps(event).encode()) for event in (message, delete))
        client = bili.Client(42)
        self.addAsyncCleanup(client.close)
        client.set_handler(Handler())
        with patch.object(bili, 'output', queue.Queue()) as output:
            await client._parse_ws_message(packet(brotli.compress(batch), ProtoVer.BROTLI))
            self.assertEqual(output.get_nowait()['raw']['data']['id'], str(key))
            self.assertEqual(output.get_nowait()['raw']['data']['ids'], [str(key)])
            self.assertTrue(output.empty())


class BiliShutdownTest(unittest.TestCase):
    def test_sc_delete_survives_full_chat_fifo_without_reordering(self):
        handler = Handler()
        key = 2**53 + 1
        output = queue.Queue(maxsize=bili.OUTPUT_LIMIT + bili.REVOKE_RESERVE)
        with patch.object(bili, 'output', output), patch.object(bili, 'dropped', 0):
            handler.handle(None, {'cmd': 'SUPER_CHAT_MESSAGE', 'data': {'id': key}})
            for _ in range(bili.OUTPUT_LIMIT):
                handler.handle(None, {'cmd': 'DANMU_MSG'})
            invalid = [{}, {'ids': []}, {'ids': '123'}, {'ids': [None, True, ' ', 'bad id', 'x' * 161, '\x1c1']}]
            for i in range(bili.REVOKE_RESERVE):
                handler.handle(None, {'cmd': 'SUPER_CHAT_MESSAGE_DELETE', 'data': invalid[i % len(invalid)]})
            handler.handle(None, {'cmd': 'SUPER_CHAT_MESSAGE_DELETE:1', 'data': {'ids': [key]}})
            handler.handle(None, {'cmd': 'SUPER_CHAT_MESSAGE_DELETE', 'data': {'ids': [None, '\ufeff123']}})
            self.assertEqual(bili.dropped, 1 + bili.REVOKE_RESERVE)
            self.assertEqual(output.qsize(), bili.OUTPUT_LIMIT + 2)
            self.assertEqual(output.get_nowait()['raw']['data']['id'], str(key))
            for _ in range(bili.OUTPUT_LIMIT - 1):
                self.assertEqual(output.get_nowait()['raw']['cmd'], 'DANMU_MSG')
            self.assertEqual(output.get_nowait()['raw']['data']['ids'], [str(key)])
            self.assertEqual(output.get_nowait()['raw']['data']['ids'], [None, '\ufeff123'])

    def test_writer_preserves_sc_identity_and_survives_bad_unicode(self):
        handler = Handler()
        ids = [2**53, 2**53 + 1]
        output = io.TextIOWrapper(io.BytesIO(), encoding='utf-8', errors='strict')
        draining = threading.Event()
        draining.set()
        with patch('workers.bili.output', queue.Queue()), patch('sys.stdout', output):
            for key in ids:
                handler.handle(None, {'cmd': 'SUPER_CHAT_MESSAGE:1', 'data': {'id': key, 'message': '\ud800'}})
            handler.handle(None, {'cmd': 'SUPER_CHAT_MESSAGE_DELETE', 'data': {'ids': ids + [7]}})
            handler.handle(SimpleNamespace(), {'cmd': '_HEARTBEAT'})
            writer(draining, threading.Event())
        rows = [json.loads(row) for row in output.buffer.getvalue().splitlines()]
        self.assertEqual([row['raw']['data']['id'] for row in rows[:2]], list(map(str, ids)))
        self.assertEqual(rows[2]['raw']['data']['ids'], [str(ids[0]), str(ids[1]), 7])
        self.assertEqual(rows[3]['type'], 'heartbeatReply')

    def test_stdin_failure_signals_stop(self):
        stopped = threading.Event()
        with patch('sys.stdin') as stream:
            stream.__iter__.side_effect = OSError('closed')
            read_stdin(stopped)
        self.assertTrue(stopped.is_set())

    def test_writer_drains_or_signals_pipe_loss_with_full_queue(self):
        for broken in (False, True):
            output = queue.Queue(maxsize=2)
            output.put_nowait(1)
            output.put_nowait(2)
            stopped = threading.Event()
            draining = threading.Event()
            draining.set()

            def write(line, **kwargs):
                if broken:
                    output.put_nowait(3)
                    raise BrokenPipeError()

            with patch('workers.bili.output', output), patch('builtins.print', side_effect=write) as printer:
                thread = threading.Thread(target=writer, args=(draining, stopped), daemon=True)
                thread.start()
                thread.join(1)
                self.assertFalse(thread.is_alive())
                self.assertEqual(stopped.is_set(), broken)
                self.assertEqual(output.qsize(), 2 if broken else 0)
                self.assertEqual([call.args[0] for call in printer.call_args_list], ['1'] if broken else ['1', '2'])
