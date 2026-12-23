import 'package:companion/coding/client.dart';
import 'package:companion/coding/coding_screen.dart';
import 'package:companion/coding/controller.dart';
import 'package:companion/coding/session_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:google_fonts/google_fonts.dart';

import 'coding_fake_server.dart';

CodingController controllerFor(FakeCodingServer s) => CodingController(
  clientFactory: (b) => CodingClient(b, client: s.client),
  loadEndpoint: () async => Uri.parse('https://dev-workstation.tail2a63a8.ts.net'),
  saveEndpoint: (_) async {},
);

Future<void> settle(WidgetTester t) async {
  for (var i = 0; i < 6; i++) {
    await t.pump(const Duration(milliseconds: 50));
  }
}

Future<void> teardown(WidgetTester t, CodingController c) async {
  await t.pumpWidget(const SizedBox());
  c.dispose();
  await t.pump(const Duration(seconds: 1));
}

void main() {
  setUpAll(() => GoogleFonts.config.allowRuntimeFetching = false);

  for (final (width, scale) in [(320.0, 2.0), (390.0, 1.0)]) {
    testWidgets('connected Coding tab shows Antigravity default and history, no overflow at ${width.toInt()} px ${scale}x', (t) async {
      t.view.physicalSize = Size(width * 3, 800 * 3);
      t.view.devicePixelRatio = 3;
      addTearDown(t.view.reset);
      final overflows = <String>[];
      final old = FlutterError.onError;
      FlutterError.onError = (d) {
        if (d.exceptionAsString().contains('overflowed')) overflows.add(d.exceptionAsString().split('\n').first);
      };
      final s = FakeCodingServer();
      final c = controllerFor(s);
      await t.pumpWidget(
        MaterialApp(
          home: MediaQuery(
            data: MediaQueryData(size: Size(width, 800), textScaler: TextScaler.linear(scale)),
            child: Scaffold(body: CodingScreen(controller: c)),
          ),
        ),
      );
      await settle(t);
      FlutterError.onError = old;
      expect(overflows, isEmpty);
      expect(find.text('Connected as Owner'), findsOneWidget);
      expect(find.text('Antigravity'), findsOneWidget);
      expect(find.text('Gemini 3.8 Pro'), findsOneWidget);
      expect(find.text('companion'), findsOneWidget);
      await t.scrollUntilVisible(find.text('Fix login'), 200, scrollable: find.byType(Scrollable).first);
      expect(find.text('Fix login'), findsOneWidget);
      await teardown(t, c);
    });
  }

  testWidgets('model picker switches model; start session posts and opens the session', (t) async {
    final s = FakeCodingServer();
    final c = controllerFor(s);
    await t.pumpWidget(
      MaterialApp(
        home: Scaffold(body: CodingScreen(controller: c)),
      ),
    );
    await settle(t);
    await t.tap(find.text('Gemini 3.8 Pro'));
    await settle(t);
    await t.tap(find.text('Gemini 3.8 Flash').last);
    await settle(t);
    expect(c.modelId, 'gemini-3.8-flash-low');
    await t.scrollUntilVisible(find.text('Start session'), 200, scrollable: find.byType(Scrollable).first);
    await t.ensureVisible(find.text('Start session'));
    await settle(t);
    await t.tap(find.text('Start session'));
    await settle(t);
    expect(s.bodies['/api/sessions']!.single, {'project': 'companion', 'agent': 'antigravity', 'model': 'gemini-3.8-flash-low', 'mode': 'ask'});
    expect(find.byType(SessionScreen), findsOneWidget);
    expect(find.text('Ask the agent something to start.'), findsOneWidget);
    await teardown(t, c);
  });

  testWidgets('offline shows Tailscale guidance and the endpoint sheet', (t) async {
    final s = FakeCodingServer(offline: true);
    final c = controllerFor(s);
    await t.pumpWidget(
      MaterialApp(
        home: Scaffold(body: CodingScreen(controller: c)),
      ),
    );
    await settle(t);
    expect(find.text('Can\'t reach it. Is Tailscale on?'), findsOneWidget);
    expect(find.text('Retry'), findsOneWidget);
    expect(find.text('New session'), findsNothing);
    await t.tap(find.byIcon(Icons.tune_rounded));
    await settle(t);
    expect(find.text('Connecting through Tailscale'), findsOneWidget);
    expect(t.widget<TextField>(find.byType(TextField)).controller!.text, 'https://dev-workstation.tail2a63a8.ts.net');
    // Coming back online: retry connects.
    s.offline = false;
    await t.tap(find.text('Save and connect'));
    await settle(t);
    expect(c.conn, Conn.connected);
    await teardown(t, c);
  });

  testWidgets('session shows streamed reply, approves explicitly, and shows diff and terminal', (t) async {
    final s = FakeCodingServer();
    s.jobs.add({'id': 'j1', 'session_id': 's1', 'prompt': 'fix', 'status': 'running'});
    s.events.addAll([
      {
        'seq': 1,
        'type': 'user',
        'data': {'text': 'fix the bug'},
        'ts': 't',
        'job_id': 'j1',
      },
      {
        'seq': 2,
        'type': 'assistant',
        'data': {'text': 'Working on', 'delta': true},
        'ts': 't',
        'job_id': 'j1',
      },
    ]);
    s.approvals.add({
      'id': 'ap1',
      'session_id': 's1',
      'job_id': 'j1',
      'kind': 'edit',
      'title': 'Edit lib/a.dart',
      'detail': '+new line',
      'risk': 'low',
      'status': 'pending',
    });
    final c = controllerFor(s);
    await c.start();
    final st = c.openSession('s1');
    await t.pumpWidget(
      MaterialApp(
        home: SessionScreen(state: st, controller: c),
      ),
    );
    await settle(t);
    expect(find.text('fix the bug'), findsOneWidget);
    s.push({
      'seq': 3,
      'type': 'assistant',
      'data': {'text': ' it', 'delta': true},
      'ts': 't',
      'job_id': 'j1',
    });
    await settle(t);
    expect(find.textContaining('Working on it'), findsOneWidget);
    expect(find.text('Stop agent'), findsOneWidget);

    expect(find.text('Edit lib/a.dart'), findsOneWidget);
    expect(s.paths.where((p) => p.startsWith('POST /api/approvals')), isEmpty);
    expect(find.text('Always approve for this session'), findsNothing, reason: 'not offered when the server cannot remember the scope');
    await t.ensureVisible(find.text('Approve once'));
    await t.pump();
    await t.tap(find.text('Approve once'));
    await settle(t);
    expect(s.bodies['/api/approvals/ap1']!.single, {'decision': 'approve', 'session_id': 's1'});
    expect(find.text('Approve once'), findsNothing);
    expect(st.approvals['ap1']!.decision, 'once');

    await t.tap(find.text('Changes'));
    await settle(t);
    expect(find.text('app/lib/a.dart'), findsOneWidget);
    expect(find.text('+new'), findsOneWidget);

    await t.tap(find.textContaining('Terminal'));
    await settle(t);
    expect(find.text('README.md'), findsOneWidget);
    await t.enterText(find.byType(TextField), 'git status');
    await t.tap(find.text('Request run'));
    await settle(t);
    expect(s.bodies['/api/sessions/s1/terminal']!.single, {'command': 'git status'});
    expect(find.text('Run command'), findsOneWidget, reason: 'pending approval shown, not executed');
    await teardown(t, c);
  });

  testWidgets('dropped stream shows reconnecting, then recovers without resending', (t) async {
    final s = FakeCodingServer();
    final c = controllerFor(s);
    await c.start();
    final st = c.openSession('s1');
    await t.pumpWidget(
      MaterialApp(
        home: SessionScreen(state: st, controller: c),
      ),
    );
    await settle(t);
    s.drop();
    await t.pump();
    await t.pump();
    expect(find.textContaining('Reconnecting'), findsOneWidget);
    await t.pump(const Duration(seconds: 2));
    await settle(t);
    expect(find.textContaining('Reconnecting'), findsNothing);
    expect(s.streams.length, 2);
    expect(s.paths.where((p) => p.endsWith('/messages')), isEmpty);
    await teardown(t, c);
  });

  testWidgets('session Chat, Changes and Terminal pills are compact and side by side', (t) async {
    t.view.physicalSize = const Size(390 * 3, 800 * 3);
    t.view.devicePixelRatio = 3;
    addTearDown(t.view.reset);
    final s = FakeCodingServer();
    final c = controllerFor(s);
    await c.start();
    final st = c.openSession('s1');
    await t.pumpWidget(
      MaterialApp(
        home: SessionScreen(state: st, controller: c),
      ),
    );
    await settle(t);
    final chat = t.getRect(find.text('Chat'));
    final changes = t.getRect(find.text('Changes'));
    final terminal = t.getRect(find.text('Terminal'));
    expect(chat.top, changes.top);
    expect(changes.top, terminal.top);
    expect(chat.right, lessThan(changes.left));
    expect(changes.right, lessThan(terminal.left));
    final pillHeight = t.getSize(find.ancestor(of: find.text('Chat'), matching: find.byType(Container)).first).height;
    expect(pillHeight, lessThan(44));
    await teardown(t, c);
  });

  testWidgets('session chat shows jump to down floating button when scrolled up and jumps to bottom', (t) async {
    t.view.physicalSize = const Size(390 * 3, 800 * 3);
    t.view.devicePixelRatio = 3;
    addTearDown(t.view.reset);
    final s = FakeCodingServer();
    // Populate events with enough assistant messages to make the ListView scrollable
    for (var i = 1; i <= 30; i++) {
      s.events.add({
        'seq': i,
        'session_id': 's1',
        'type': i.isOdd ? 'user' : 'assistant',
        'data': {
          'text': 'Message $i with long enough content to take plenty of vertical space on the mobile screen.',
        },
        'ts': 't',
      });
    }

    final c = controllerFor(s);
    await c.start();
    final st = c.openSession('s1');
    await t.pumpWidget(
      MaterialApp(
        home: SessionScreen(state: st, controller: c),
      ),
    );
    await settle(t);
    expect(st.items.length, 30);

    // Initial followTail puts it at the bottom, so jump button should not be visible initially
    expect(find.bySemanticsLabel('Jump to latest message'), findsNothing);

    // Find the chat Scrollable and scroll up to 0
    final chatList = find.byType(ListView).first;
    final scrollState = t.state<ScrollableState>(find.descendant(of: chatList, matching: find.byType(Scrollable)).first);
    // Initially scroll to bottom
    scrollState.position.jumpTo(scrollState.position.maxScrollExtent);
    await t.pump();
    await settle(t);

    expect(find.bySemanticsLabel('Jump to latest message'), findsNothing);

    // Scroll up towards top
    scrollState.position.jumpTo(0);
    await t.pump();
    await settle(t);

    // Jump button appears
    final jumpBtn = find.bySemanticsLabel('Jump to latest message');
    expect(jumpBtn, findsOneWidget);

    // Tap jump to bottom button
    await t.tap(jumpBtn);
    await settle(t);

    // After jumping to bottom, jump button disappears
    expect(find.bySemanticsLabel('Jump to latest message'), findsNothing);
    await teardown(t, c);
  });
}
