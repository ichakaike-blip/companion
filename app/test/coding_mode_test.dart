import 'package:companion/coding/client.dart';
import 'package:companion/coding/controller.dart';
import 'package:companion/coding/models.dart';
import 'package:companion/coding/session_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:google_fonts/google_fonts.dart';
import 'coding_fake_server.dart';

Future<void> settle(WidgetTester t) async {
  for (var i = 0; i < 6; i++) {
    await t.pump(const Duration(milliseconds: 50));
  }
}

CodingController controllerFor(FakeCodingServer s) => CodingController(
  clientFactory: (b) => CodingClient(b, client: s.client),
  loadEndpoint: () async => Uri.parse('https://dev-workstation.tail2a63a8.ts.net'),
  saveEndpoint: (_) async {},
);

void main() {
  setUpAll(() => GoogleFonts.config.allowRuntimeFetching = false);

  group('permission modes', () {
    test('wire names map to modes; unknown ones fall back to Ask', () {
      expect(PermissionMode.of('auto'), PermissionMode.auto);
      expect(PermissionMode.of('edits'), PermissionMode.edits);
      expect(PermissionMode.of('ask'), PermissionMode.ask);
      expect(PermissionMode.of('yolo'), PermissionMode.ask);
      expect(PermissionMode.of(null), PermissionMode.ask);
      expect(PermissionMode.auto.label, 'Approve for me');
      expect(PermissionMode.auto.explain, contains('git push'));
    });

    test('the last mode picked on the server is the default for new sessions, and is sent', () async {
      final s = FakeCodingServer()..lastMode = 'auto';
      final c = controllerFor(s);
      await c.start();
      expect(c.mode, PermissionMode.auto);
      c.pickProject('companion');
      await c.createSession(title: 'auto test');
      expect(s.bodies['/api/sessions']!.last['mode'], 'auto');
      expect(c.sessions.first.mode, 'auto');
      c.pickMode(PermissionMode.ask);
      await c.createSession();
      expect(s.bodies['/api/sessions']!.last['mode'], 'ask');
      c.dispose();
    });

    test('without a saved mode, new sessions ask', () async {
      final s = FakeCodingServer();
      final c = controllerFor(s);
      await c.start();
      expect(c.mode, PermissionMode.ask);
      c.dispose();
    });

    testWidgets('Permissions sheet switches the open session to Approve for me', (t) async {
      final s = FakeCodingServer();
      final c = controllerFor(s);
      await c.start();
      final st = c.openSession('s1');
      await t.pumpWidget(MaterialApp(home: SessionScreen(state: st, controller: c)));
      await settle(t);
      expect(find.textContaining('· Ask'), findsOneWidget, reason: 'header shows the current mode');
      await t.tap(find.bySemanticsLabel('Permissions and remembered approvals'));
      await settle(t);
      expect(find.text('Approve for me'), findsOneWidget);
      expect(find.text(PermissionMode.ask.explain), findsOneWidget);
      await t.tap(find.text('Approve for me'));
      await settle(t);
      expect(s.bodies['/api/sessions/s1/mode']!.single, {'mode': 'auto'});
      expect(st.session!.mode, 'auto');
      expect(c.mode, PermissionMode.auto, reason: 'next new session defaults to the same mode');
      expect(c.sessions.firstWhere((x) => x.id == 's1').mode, 'auto');
      expect(find.text(PermissionMode.auto.explain), findsOneWidget);
      // Tapping the mode that's already on sends nothing.
      await t.tap(find.text('Approve for me').last);
      await settle(t);
      expect(s.bodies['/api/sessions/s1/mode'], hasLength(1));
      await t.pumpWidget(const SizedBox());
      c.dispose();
      await t.pump(const Duration(seconds: 1));
    });

    testWidgets('a mode change made elsewhere (web page) shows up in the open session', (t) async {
      final s = FakeCodingServer();
      final c = controllerFor(s);
      await c.start();
      final st = c.openSession('s1');
      await t.pumpWidget(MaterialApp(home: SessionScreen(state: st, controller: c)));
      await settle(t);
      s.push({
        'seq': 50,
        'type': 'mode',
        'data': {'session_id': 's1', 'mode': 'auto', 'by': 'owner@example.com'},
        'ts': 't',
        'job_id': null,
      });
      await settle(t);
      expect(st.session!.mode, 'auto');
      expect(find.textContaining('· Approve for me'), findsOneWidget);
      await t.pumpWidget(const SizedBox());
      c.dispose();
      await t.pump(const Duration(seconds: 1));
    });
  });
}
