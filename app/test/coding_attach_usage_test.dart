import 'dart:convert';
import 'package:companion/coding/client.dart';
import 'package:companion/coding/coding_screen.dart';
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

Future<void> done(WidgetTester t, CodingController c) async {
  await t.pumpWidget(const SizedBox());
  c.dispose();
  await t.pump(const Duration(seconds: 1));
}

void main() {
  setUpAll(() => GoogleFonts.config.allowRuntimeFetching = false);

  test('attachments go as base64 with their type; steer and the server answer round-trip', () async {
    final s = FakeCodingServer()..steerAnswer = 'interrupted';
    final c = CodingClient(Uri.parse('https://dev-workstation.tail2a63a8.ts.net'), client: s.client);
    final r = await c.postMessage('s1', 'look', files: [OutgoingFile('shot.png', 'image/png', [1, 2, 3])]);
    expect(r.steered, isNull);
    final body = s.bodies['/api/sessions/s1/messages']!.last;
    expect(body['attachments'], [
      {'name': 'shot.png', 'mime': 'image/png', 'data': base64Encode([1, 2, 3])},
    ]);
    expect(body.containsKey('steer'), isFalse);
    s.jobs.last['status'] = 'running';
    final r2 = await c.postMessage('s1', 'change of plan', steer: true);
    expect(r2.steered, 'interrupted');
    expect(s.bodies['/api/sessions/s1/messages']!.last['steer'], isTrue);
  });

  test('a message sent while a job runs steers it and says how', () async {
    final s = FakeCodingServer()..steerAnswer = 'added';
    s.jobs.add({'id': 'j1', 'session_id': 's1', 'prompt': 'go', 'status': 'running'});
    final c = controllerFor(s);
    await c.start();
    final st = c.openSession('s1');
    await st.start();
    final notes = <String>[];
    expect(await st.send('use the other file', onInfo: notes.add), isNull);
    expect(s.bodies['/api/sessions/s1/messages']!.last['steer'], isTrue);
    expect(notes.single, contains('Added to what the agent is doing now'));
    c.dispose();
  });

  test('files sent with a message show under it', () {
    final items = buildTranscript([
      CodingEvent.fromJson({
        'seq': 1,
        'type': 'user',
        'job_id': 'j1',
        'data': {
          'text': 'what is this?',
          'attachments': [
            {'name': 'shot.png', 'kind': 'image', 'path': '.companion-uploads/x/shot.png'},
          ],
          'steer': 'added',
        },
      }),
    ]);
    expect(items.single.files, ['shot.png']);
    expect(items.single.steered, isTrue);
  });

  testWidgets('the + button replaces the phone icon and holds photos, files and the emulator switch', (t) async {
    final s = FakeCodingServer();
    final c = controllerFor(s);
    await c.start();
    final st = c.openSession('s1');
    await t.pumpWidget(MaterialApp(home: SessionScreen(state: st, controller: c)));
    await settle(t);
    expect(find.byIcon(Icons.phone_android_rounded), findsNothing);
    await t.tap(find.bySemanticsLabel('Attach files'));
    await settle(t);
    expect(find.text('Photo or screenshot'), findsOneWidget);
    expect(find.text('Camera'), findsOneWidget);
    expect(find.text('PDF or file'), findsOneWidget);
    expect(find.text('Paste image'), findsOneWidget);
    await t.tap(find.text('Needs the Android emulator'));
    await settle(t);
    Navigator.of(t.element(find.text('Camera'))).pop();
    await settle(t);
    expect(find.bySemanticsLabel('Attach files (emulator on)'), findsOneWidget);
    await done(t, c);
  });

  testWidgets('New project creates it on the server and selects it', (t) async {
    t.view.physicalSize = const Size(390 * 3, 2400 * 3);
    t.view.devicePixelRatio = 3;
    addTearDown(t.view.reset);
    final s = FakeCodingServer();
    final c = controllerFor(s);
    await c.start();
    await t.pumpWidget(MaterialApp(home: Scaffold(body: CodingScreen(controller: c))));
    await settle(t);
    await t.tap(find.text('New project'));
    await settle(t);
    await t.enterText(find.byType(TextField).last, '../bad');
    await t.tap(find.text('Create project'));
    await settle(t);
    expect(find.textContaining('Use letters, digits'), findsOneWidget);
    expect(s.bodies['/api/projects'], isNull);
    await t.enterText(find.byType(TextField).last, 'fresh-app');
    await t.tap(find.text('Also create a private GitHub repo'));
    await t.tap(find.text('Create project'));
    await settle(t);
    expect(s.bodies['/api/projects']!.single, {'name': 'fresh-app', 'github': true});
    expect(c.projectId, 'fresh-app');
    expect(find.textContaining('https://github.com/ichakaike-blip/fresh-app'), findsOneWidget);
    await done(t, c);
  });

  testWidgets('Coding tab shows plan usage for each agent', (t) async {
    t.view.physicalSize = const Size(390 * 3, 2400 * 3);
    t.view.devicePixelRatio = 3;
    addTearDown(t.view.reset);
    final s = FakeCodingServer();
    final c = controllerFor(s);
    await c.start();
    await t.pumpWidget(MaterialApp(home: Scaffold(body: CodingScreen(controller: c))));
    await settle(t);
    await t.scrollUntilVisible(find.text('Plan usage'), 200, scrollable: find.byType(Scrollable).first);
    await settle(t);
    expect(find.text('GPT · Amazon Bedrock'), findsOneWidget);
    expect(find.textContaining('\$0.7946 estimated this month'), findsOneWidget);
    expect(find.text('Kiro · KIRO POWER'), findsOneWidget);
    expect(find.text('Cursor · Plus'), findsOneWidget);
    expect(find.text('14.2% used'), findsOneWidget);
    expect(find.text('37.7% used'), findsOneWidget);
    expect(find.textContaining('3,774.4 of 10,000 credits'), findsOneWidget);
    expect(find.text('Codex · plus'), findsOneWidget);
    expect(find.text('100% used'), findsOneWidget);
    expect(find.text("You're out of Codex messages"), findsOneWidget);
    expect(find.text('agy not signed in'), findsOneWidget);
    expect(s.paths.where((p) => p == 'GET /api/usage'), hasLength(1));
    await done(t, c);
  });
}
