import base64, http.server, importlib.util, json, os, pathlib, sqlite3, tempfile, threading, unittest
from unittest.mock import patch
spec = importlib.util.spec_from_file_location('bridge', pathlib.Path(__file__).parents[1] / 'src/bridge/harbor_bridge.py')
bridge = importlib.util.module_from_spec(spec); spec.loader.exec_module(bridge)

PARENT = 'ses_d8d6cc005ffeParentSession1'
CHILD = 'ses_d8d6cc005ffdchildAAAAAAAA'
OTHER = 'ses_d8d6cc005ffcotherBBBBBBBB'

def database(path, cwd):
    """The parts of OpenCode's schema Harbor reads, with one session, its subagent, and a session elsewhere."""
    db = sqlite3.connect(path)
    db.executescript('''
      create table session_v2 (id text primary key, project_id text, parent_id text, directory text, title text, time_created integer, time_updated integer,
        time_busy integer, time_idle integer, idle_outcome text, time_archived integer);
      create table session_message (id text primary key, session_id text, type text, seq integer, time_created integer, time_updated integer, data text);
      create table session_part (message_id text, session_id text, ordinal integer, type text, call_id text, time_created integer, time_updated integer, data text);
    ''')
    db.execute('insert into session_v2 values (?,?,?,?,?,?,?,?,?,?,?)', (PARENT, 'p', None, cwd, 'Fix the build', 1700000000000, 1700000100000, 1700000050000, 1700000090000, 'succeeded', None))
    db.execute('insert into session_v2 values (?,?,?,?,?,?,?,?,?,?,?)', (CHILD, 'p', PARENT, cwd, 'Explore', 1700000010000, 1700000020000, None, None, None, None))
    db.execute('insert into session_v2 values (?,?,?,?,?,?,?,?,?,?,?)', (OTHER, 'p', None, cwd, 'New session - 2026-12-13T10:00:00.000Z', 1700000000000, 1700000200000, 1700000300000, 1700000250000, None, None))
    db.execute('insert into session_v2 values (?,?,?,?,?,?,?,?,?,?,?)', ('ses_archivedCCCCCCCC', 'p', None, cwd, 'Old', 1, 2, None, None, None, 5))
    message = lambda id, session, kind, seq, data: db.execute('insert into session_message values (?,?,?,?,?,?,?)', (id, session, kind, seq, 1700000000000 + seq, 1700000000000 + seq, json.dumps(data)))
    message('msg_1', PARENT, 'user', 1, {'time': {'created': 1700000000001}, 'text': 'Why does the build fail?'})
    message('msg_2', PARENT, 'assistant', 2, {'time': {'created': 1700000000002, 'completed': 1700000060000}, 'model': {'id': 'claude-sonnet-5-5', 'providerID': 'anthropic'}, 'content': [], 'cost': 0.25,
            'tokens': {'input': 100, 'output': 20, 'reasoning': 5, 'cache': {'read': 1000, 'write': 50}}})
    message('msg_3', PARENT, 'idle', 3, {'outcome': 'succeeded'})
    message('msg_4', CHILD, 'assistant', 1, {'time': {'created': 1700000010000}, 'model': {'id': 'qwen'}, 'cost': 0, 'tokens': {'input': 10, 'output': 1, 'reasoning': 0, 'cache': {'read': 0, 'write': 0}}})
    db.execute('insert into session_part values (?,?,?,?,?,?,?,?)', ('msg_2', PARENT, 0, 'reasoning', None, 0, 0, json.dumps({'type': 'reasoning', 'text': 'thinking'})))
    db.execute('insert into session_part values (?,?,?,?,?,?,?,?)', ('msg_2', PARENT, 1, 'text', None, 0, 0, json.dumps({'type': 'text', 'text': 'A missing import.'})))
    db.commit(); db.close()

class Server(http.server.BaseHTTPRequestHandler):
    routes = {}
    def do_GET(self):
        expected = 'Basic ' + base64.b64encode(b'opencode:secret').decode()
        if self.headers.get('Authorization') != expected: self.send_response(401); self.end_headers(); return
        body = self.routes.get(self.path)
        self.send_response(404 if body is None else 200); self.end_headers()
        if body is not None: self.wfile.write(json.dumps(body).encode())
    def log_message(self, *_): pass

class OpenCodeTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory(); root = pathlib.Path(self.dir.name)
        self.cwd = os.path.realpath(self.dir.name)
        (root / 'data/opencode').mkdir(parents=True); (root / 'state/opencode').mkdir(parents=True)
        database(root / 'data/opencode/opencode.db', self.cwd)
        self.env = patch.dict(os.environ, {'XDG_DATA_HOME': str(root / 'data'), 'XDG_STATE_HOME': str(root / 'state')}); self.env.start()
        self.state = root / 'state/opencode/service.json'
    def tearDown(self):
        self.env.stop(); self.dir.cleanup()
    def serve(self, routes):
        Server.routes = routes
        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Server)
        threading.Thread(target=server.serve_forever, daemon=True).start(); self.addCleanup(server.server_close); self.addCleanup(server.shutdown)
        self.state.write_text(json.dumps({'url': 'http://127.0.0.1:%d' % server.server_port, 'password': 'secret', 'pid': 1}))

    def test_ids_launch_flags_and_validation(self):
        identity = bridge.opencode_new_id(1797218582.556)
        self.assertRegex(identity, r'^ses_[0-9a-f]{12}[A-Za-z0-9]{14}$')
        self.assertTrue(identity.startswith('ses_d8d6cbfe'))  # OpenCode's descending time prefix
        self.assertLess(bridge.opencode_new_id(1797218600), identity)  # newer sorts first
        self.assertTrue(bridge.valid_identity('opencode', PARENT)); self.assertFalse(bridge.valid_identity('opencode', '../../etc'))
        self.assertFalse(bridge.valid_identity('claude', PARENT)); self.assertFalse(bridge.valid_identity('opencode', '123e4567-e89b-12d3-a456-426614174000'))
        self.assertEqual(bridge.session_args('opencode', None, None, PARENT), ['--session', PARENT])
        self.assertEqual(bridge.permission_args('opencode', 'standard'), []); self.assertEqual(bridge.permission_args('opencode', 'full-access'), ['--auto'])
        self.assertFalse(bridge.conversation_busy('opencode', PARENT)); self.assertIsNone(bridge.identify('opencode', 1))

    def test_activity_prefers_requests_then_running_then_failure(self):
        self.assertEqual(bridge.opencode_activity({}, True, [{'id': 'per_1'}], []), ('attention', 'Approval requested'))
        self.assertEqual(bridge.opencode_activity({}, True, [], [{'id': 'frm_1'}]), ('attention', 'Input requested'))
        self.assertEqual(bridge.opencode_activity({}, True, [], []), ('working', ''))
        self.assertEqual(bridge.opencode_activity({'outcome': 'failed'}, False, [], [])[0], 'error')
        self.assertEqual(bridge.opencode_activity({'outcome': 'interrupted'}, False, [], []), ('idle', ''))
        self.assertEqual(bridge.opencode_activity(None, False, [], []), ('idle', ''))

    def test_history_lists_top_level_sessions_in_the_folder(self):
        self.state.write_text('{}')  # no server: nothing is "running elsewhere"
        rows = {row['conversationId']: row for row in bridge.history('opencode', self.cwd)}
        self.assertEqual(set(rows), {PARENT, OTHER})
        self.assertEqual(rows[PARENT]['name'], 'Fix the build'); self.assertTrue(rows[PARENT]['hasMessages']); self.assertEqual(rows[PARENT]['launcher'], 'opencode')
        self.assertEqual(rows[PARENT]['updatedAt'], 1700000100); self.assertFalse(rows[PARENT]['externalActive'])
        self.assertEqual(rows[OTHER]['name'], 'Untitled chat'); self.assertFalse(rows[OTHER]['hasMessages'])
        self.assertEqual(bridge.history('opencode', '/elsewhere'), [])
        self.assertEqual([r['conversationId'] for r in bridge.history('opencode', self.cwd, PARENT)], [PARENT])

    def test_no_database_means_no_history_or_usage(self):
        with patch.dict(os.environ, {'XDG_DATA_HOME': self.dir.name + '/missing'}):
            self.assertEqual(bridge.history('opencode', self.cwd), [])
            self.assertEqual(bridge.opencode_usage_conversations(), [])
            self.assertIn('error', bridge.chat_usage('opencode', self.cwd, PARENT))

    def test_preview_shows_text_but_not_reasoning(self):
        result = bridge.preview('opencode', self.cwd, PARENT)
        self.assertEqual(result, {'messageCount': 2, 'messages': [{'role': 'user', 'text': 'Why does the build fail?'}, {'role': 'assistant', 'text': 'A missing import.'}]})
        self.assertIn('error', bridge.preview('opencode', self.cwd, 'ses_unknown12345'))
        self.assertIn('error', bridge.preview('opencode', self.cwd, '../x'))

    def test_usage_counts_recorded_cost_and_subagents(self):
        chat = bridge.chat_usage('opencode', self.cwd, PARENT, {})
        self.assertEqual(chat['subagents'], 1)
        self.assertEqual(chat['tokens'], {'inputTokens': 1160, 'outputTokens': 26, 'cacheReadTokens': 1000, 'cacheWriteTokens': 50, 'reasoningTokens': 5, 'totalTokens': 1186})
        self.assertAlmostEqual(chat['cost']['usd'], 0.25); self.assertEqual(chat['cost']['recorded'], 2); self.assertEqual(chat['cost']['unpriced'], 0)
        conversations = bridge.opencode_usage_conversations()
        self.assertEqual(len(conversations), 1)  # the subagent joins the session that started it
        self.assertEqual(conversations[0]['tokens']['totalTokens'], 1186)
        totals = bridge.usage_totals('opencode', conversations, [], 1700000100, {})
        self.assertEqual(totals['sessions'], 1); self.assertEqual(totals['periods']['day']['sessions'], 1)

    def test_live_status_comes_from_the_local_server(self):
        self.serve({'/api/session/' + PARENT: {'data': {'id': PARENT, 'title': 'Fix the build'}}, '/api/session/active': {'data': {PARENT: {'type': 'running'}}},
                    '/api/session/' + PARENT + '/permission': {'data': [{'id': 'per_1', 'sessionID': PARENT, 'action': 'bash', 'resources': ['rm']}]},
                    '/api/session/' + PARENT + '/form': {'data': []}})
        info, activity, reason = bridge.opencode_live(PARENT)
        self.assertEqual((info['title'], activity, reason), ('Fix the build', 'attention', 'Approval requested'))
        self.assertEqual(bridge.opencode_live('ses_notcreatedyet1'), (None, 'idle', ''))  # 404 until the first prompt
        self.assertTrue(next(r for r in bridge.history('opencode', self.cwd) if r['conversationId'] == PARENT)['externalActive'])

    def test_server_is_local_only_and_stored_state_is_the_fallback(self):
        self.state.write_text(json.dumps({'url': 'http://example.invalid:4096', 'password': 'secret'}))
        self.assertEqual(bridge.opencode_service(), (None, None))
        with self.assertRaises(OSError): bridge.opencode_live(PARENT)
        self.assertEqual(bridge.opencode_stored(PARENT), {'title': 'Fix the build', 'outcome': 'succeeded', 'running': False})
        self.assertTrue(bridge.opencode_stored(OTHER)['running'])
        self.assertIsNone(bridge.opencode_stored('ses_unknown12345'))

if __name__ == '__main__': unittest.main()
