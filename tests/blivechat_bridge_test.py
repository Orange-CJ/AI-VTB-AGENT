import json
import os
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import aiohttp

from workers.blivechat import (
    AUTH_CODE_ROOM, DEL_ROOM, DEL_SUPER_CHAT, GIFT, MEMBER, ROOM_INIT,
    MAX_OUTBOUND_FRAME_BYTES, SUPER_CHAT, TEXT, event_from_command, forward, relay,
)


class BliveChatBridgeTest(unittest.IsolatedAsyncioTestCase):
    async def test_relay_backs_off_until_connection_is_stable(self):
        session = MagicMock()
        clock = MagicMock()
        clock.time.side_effect = [0, 1, 2, 3, 4, 5, 6, 17]
        sleep = AsyncMock(side_effect=[None, None, None, RuntimeError('done')])
        with patch.dict(os.environ, BLC_PORT='1234', BLC_TOKEN='token'), \
                patch('workers.blivechat.aiohttp.ClientSession') as factory, \
                patch('workers.blivechat.forward', AsyncMock()), \
                patch('workers.blivechat.watch_delivery', AsyncMock()), \
                patch('workers.blivechat.asyncio.get_running_loop', return_value=clock), \
                patch('workers.blivechat.asyncio.sleep', sleep):
            factory.return_value.__aenter__.return_value = session
            with self.assertRaisesRegex(RuntimeError, 'done'):
                await relay({'port': 1235, 'room': '42', 'token': 'test'})
        self.assertEqual([call.args[0] for call in sleep.await_args_list], [0.5, 1, 2, 0.5])
        self.assertEqual(factory.call_args.kwargs['timeout'].total, 5)

    def test_event_from_command_maps_text_gift_member_and_super_chat(self):
        text_row = [0] * 19
        text_row[2] = '观众A'
        text_row[4] = '你好呀'
        text_row[11] = 'msg-1'
        text_row[16] = 'open-1'
        text_row[18] = False
        self.assertEqual(
            event_from_command(TEXT, text_row),
            {'id': 'msg-1', 'open_id': 'open-1', 'nickname': '观众A', 'kind': 'chat', 'text': '你好呀'},
        )

        self.assertEqual(
            event_from_command(GIFT, {'id': 'g-1', 'uid': 'open-2', 'authorName': '观众B', 'giftName': '花', 'num': 3}),
            {'id': 'g-1', 'open_id': 'open-2', 'nickname': '观众B', 'kind': 'gift', 'giftName': '花', 'count': 3,
             'totalCoin': 0, 'totalFreeCoin': 0},
        )

        self.assertEqual(
            event_from_command(MEMBER, {'id': 'm-1', 'uid': 'open-3', 'authorName': '观众C', 'privilegeType': 3}),
            {'id': 'm-1', 'open_id': 'open-3', 'nickname': '观众C', 'kind': 'guard', 'level': 3},
        )

        self.assertEqual(
            event_from_command(
                SUPER_CHAT,
                {'id': 9988, 'uid': 'open-4', 'authorName': 'SC金主', 'price': 30, 'content': '继续加油'},
            ),
            {'id': '9988', 'open_id': 'open-4', 'nickname': 'SC金主', 'kind': 'sc', 'price': 30, 'text': '继续加油'},
        )

        self.assertEqual(
            event_from_command(DEL_SUPER_CHAT, {'ids': [9988, 'sc-2']}),
            {'kind': 'sc_del', 'ids': ['9988', 'sc-2']},
        )
        self.assertIsNone(event_from_command(DEL_SUPER_CHAT, {'ids': []}))

    def test_gift_keeps_paid_and_free_coin_totals_separate(self):
        for gold, free in [(1000, 0), (0, 100), (0, 0)]:
            with self.subTest(gold=gold, free=free):
                raw = event_from_command(GIFT, {
                    'id': 'g', 'uid': 'open', 'authorName': '观众', 'giftName': '花', 'num': 1,
                    'totalCoin': gold, 'totalFreeCoin': free,
                })
                self.assertEqual(raw['totalCoin'], gold)
                self.assertEqual(raw['totalFreeCoin'], free)

    async def test_forward_keeps_room_open_and_drops_oversized_events(self):
        room = {'roomKey': {'type': AUTH_CODE_ROOM}, 'roomId': '42'}
        frames = [
            {'cmd': ROOM_INIT, 'extra': room},
            {'cmd': DEL_ROOM, 'extra': {'roomKey': room['roomKey']}},
            {'cmd': SUPER_CHAT, 'extra': room, 'data': {'content': '你' * 1500}},
            {'cmd': SUPER_CHAT, 'extra': room, 'data': {'content': '你好'}},
            {'cmd': DEL_ROOM, 'extra': room},
        ]

        async def source():
            for frame in frames:
                yield SimpleNamespace(type=aiohttp.WSMsgType.TEXT, json=lambda: frame)

        target = SimpleNamespace(send_str=AsyncMock())
        await forward(source(), target, '42')
        sent = [json.loads(call.args[0]) for call in target.send_str.await_args_list]
        self.assertEqual([frame['type'] for frame in sent], ['room_ready', 'event', 'room_closed'])
        self.assertEqual(sent[1]['raw']['text'], '你好')

    async def test_bulk_deletes_reach_the_kernel_in_order_within_frame_limit(self):
        room = {'roomKey': {'type': AUTH_CODE_ROOM}, 'roomId': '42'}
        ids = [str(10**18 + i) for i in range(400)]

        async def source():
            yield SimpleNamespace(type=aiohttp.WSMsgType.TEXT, json=lambda: {
                'cmd': DEL_SUPER_CHAT, 'extra': room, 'data': {'ids': ids},
            })

        target = SimpleNamespace(send_str=AsyncMock())
        await forward(source(), target, '42')
        frames = [call.args[0] for call in target.send_str.await_args_list]
        self.assertTrue(all(len(frame.encode()) <= MAX_OUTBOUND_FRAME_BYTES for frame in frames))
        self.assertEqual([key for frame in frames[1:] for key in json.loads(frame)['raw']['ids']], ids)
