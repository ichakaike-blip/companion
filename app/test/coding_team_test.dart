import 'package:companion/coding/client.dart';
import 'package:companion/coding/coding_screen.dart';
import 'package:companion/coding/controller.dart';
import 'package:companion/coding/team_screen.dart';
import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:companion/coding/image_clipboard.dart';
import 'package:companion/coding/team_usage_panel.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:google_fonts/google_fonts.dart';
import 'coding_fake_server.dart';

void main() {
  setUpAll(() => GoogleFonts.config.allowRuntimeFetching = false);
  test('team client preserves model choices and uses authenticated stop/resume requests', () async {
    final server = FakeCodingServer();
    final c = CodingClient(Uri.parse('https://dev-workstation.tail2a63a8.ts.net'), client: server.client);
    expect((await c.teamConfig())['agents'], isNotEmpty);
    await c.createTeam({'project': 'alpha', 'prompt': 'Build parser', 'agy_model': 'gemini', 'kiro_model': 'small', 'codex_model': 'bedrock', 'max_passes': 2});
    expect(server.bodies['/api/teams']!.single['kiro_model'], 'small');
    await c.teamAction('team1', resume: false);
    await c.teamAction('team1', resume: true);
    await c.teamVoice(null, {'action': 'start'});
    await c.teamVoice('team1', {'action': 'cancel', 'id': 'voice-test'});
    expect(server.paths, contains('POST /api/teams/draft/voice'));
    expect(server.paths, contains('POST /api/teams/team1/voice'));
    expect(server.paths, contains('POST /api/teams/team1/cancel'));
    expect(server.paths, contains('POST /api/teams/team1/resume'));
    c.close();
  });
  test('Team usage requests the selected chat and a fresh account reading', () async {
    final server=FakeCodingServer();final c=CodingClient(Uri.parse('https://dev-workstation.tail2a63a8.ts.net'),client:server.client);
    final data=await c.teamUsage(fresh:true,teamId:'team1');
    expect(data['gpt']['month']['usd'],.7945539);expect(server.requests.last.url.queryParameters,{'fresh':'1','team':'team1'});c.close();
  });
  testWidgets('Coding exposes a separate Team workspace', (t) async {
    final server = FakeCodingServer();
    final c = CodingController(
      clientFactory: (b) => CodingClient(b, client: server.client),
      loadEndpoint: () async => Uri.parse('https://dev-workstation.tail2a63a8.ts.net'),
      saveEndpoint: (_) async {},
    );
    await c.start();
    await t.pumpWidget(
      MaterialApp(
        home: Scaffold(body: CodingScreen(controller: c)),
      ),
    );
    for (var i = 0; i < 8; i++) {
      await t.pump(const Duration(milliseconds: 50));
    }
    await t.tap(find.text('Team'));
    for (var i = 0; i < 10; i++) {
      await t.pump(const Duration(milliseconds: 50));
    }
    expect(find.byType(TeamScreen), findsOneWidget);
    expect(find.text('What shall we build?'), findsOneWidget);
    expect(find.byTooltip('Dictate message'), findsOneWidget);
    await t.tap(find.text('Usage'));
    await t.pumpAndSettle();
    expect(find.byType(TeamUsagePanel),findsOneWidget);
    expect(server.paths, contains('GET /api/teams/config'));
    expect(t.takeException(), isNull);
    await t.pumpWidget(const SizedBox());
    c.dispose();
    await t.pump(const Duration(seconds: 4));
  });
  testWidgets('Team creates a bounded run with explicit models and default worktree', (t) async {
    final server = FakeCodingServer();
    server.agents[2] = {
      'id': 'antigravity',
      'name': 'AGY',
      'available': true,
      'defaultModel': 'gemini-team',
      'models': [
        {'id': 'gemini-team', 'name': 'Gemini Team'},
      ],
    };
    final c = CodingController(
      clientFactory: (b) => CodingClient(b, client: server.client),
      loadEndpoint: () async => Uri.parse('https://dev-workstation.tail2a63a8.ts.net'),
      saveEndpoint: (_) async {},
    );
    await c.start();
    await t.pumpWidget(MaterialApp(home: TeamScreen(controller: c)));
    for (var i = 0; i < 8; i++) {
      await t.pump(const Duration(milliseconds: 50));
    }
    await t.enterText(find.byType(TextField), 'Fix parser');
    FocusManager.instance.primaryFocus?.unfocus();
    t.testTextInput.hide();
    await t.pump();
    await t.pump();
    await t.pump();
    await t.tap(find.byTooltip('Send message'));
    for (var i = 0; i < 8; i++) {
      await t.pump(const Duration(milliseconds: 50));
    }
    final body = server.bodies['/api/teams']!.single;
    expect(body['agy_model'], 'gemini-team');
    expect(body['kiro_model'], isNotEmpty);
    expect(body['codex_model'], isNotEmpty);
    expect(body['worktree'], true);
    expect(body['max_passes'], 2);
    expect(body['mode'], 'edits');
    expect(body['chat'], true);
    expect(t.takeException(), isNull);
    await t.pumpWidget(const SizedBox());
    c.dispose();
    await t.pump(const Duration(seconds: 4));
  });
  testWidgets('Team can select Cursor in place of Kiro', (t) async {
    final server = FakeCodingServer();
    server.agents[2] = {
      'id': 'antigravity',
      'name': 'AGY',
      'available': true,
      'defaultModel': 'gemini-team',
      'models': [
        {'id': 'gemini-team', 'name': 'Gemini Team'},
      ],
    };
    server.agents.add({'id':'cursor','name':'Cursor','available':true,'defaultModel':'composer-2.5[fast=false]','models':[{'id':'composer-2.5[fast=false]','name':'Composer 2.5'}]});
    final c = CodingController(
      clientFactory: (b) => CodingClient(b, client: server.client),
      loadEndpoint: () async => Uri.parse('https://dev-workstation.tail2a63a8.ts.net'),
      saveEndpoint: (_) async {},
    );
    await c.start();
    await t.pumpWidget(MaterialApp(home: TeamScreen(controller: c)));
    for (var i = 0; i < 8; i++) {
      await t.pump(const Duration(milliseconds: 50));
    }
    await t.tap(find.byTooltip('Chat settings'));
    await t.pumpAndSettle();
    await t.tap(find.byKey(const ValueKey('Executor:kiro')));
    await t.pumpAndSettle();
    await t.tap(find.text('Cursor').last);
    await t.pumpAndSettle();
    expect(find.text('Cursor model'),findsOneWidget);
    await t.tapAt(const Offset(10,10));
    await t.pumpAndSettle();
    await t.enterText(find.byType(TextField), 'Fix parser');
    FocusManager.instance.primaryFocus?.unfocus();
    t.testTextInput.hide();
    await t.pump();
    await t.pump();
    await t.pump();
    await t.tap(find.byTooltip('Send message'));
    for (var i = 0; i < 8; i++) {
      await t.pump(const Duration(milliseconds: 50));
    }
    final body = server.bodies['/api/teams']!.single;
    expect(body['agy_model'], 'gemini-team');
    expect(body['executor'],'cursor');
    expect(body['cursor_model'],'composer-2.5[fast=false]');
    expect(body.containsKey('kiro_model'),isFalse);
    expect(body['codex_model'], isNotEmpty);
    expect(body['worktree'], true);
    expect(body['max_passes'], 2);
    expect(body['mode'], 'edits');
    expect(body['chat'], true);
    expect(t.takeException(), isNull);
    await t.pumpWidget(const SizedBox());
    c.dispose();
    await t.pump(const Duration(seconds: 4));
  });
  testWidgets('Team jump arrow appears away from latest and preserves reading position', (t) async {
    final server = FakeCodingServer();
    server.agents[2] = {'id':'antigravity','name':'AGY','available':true,'defaultModel':'gemini-team','models':[{'id':'gemini-team','name':'Gemini Team'}]};
    server.teamMessages.addAll(List.generate(20, (i) => {'id':'message-$i','role':'agy','text':'Earlier update $i\nMore details\nAnother detail','attachments':<Object>[]}));
    final c = CodingController(clientFactory:(b)=>CodingClient(b,client:server.client),loadEndpoint:() async=>Uri.parse('https://dev-workstation.tail2a63a8.ts.net'),saveEndpoint:(_)async{});
    await c.start();
    await t.pumpWidget(MaterialApp(home:TeamScreen(controller:c)));
    for(var i=0;i<10;i++){await t.pump(const Duration(milliseconds:50));}
    await t.enterText(find.byType(TextField),'Start team chat');
    FocusManager.instance.primaryFocus?.unfocus(); t.testTextInput.hide();
    await t.pump();
    await t.tap(find.byTooltip('Send message'));
    for(var i=0;i<12;i++){await t.pump(const Duration(milliseconds:50));}
    final list=find.byWidgetPredicate((w)=>w is ListView && w.controller!=null);
    final controller=t.widget<ListView>(list).controller!;
    expect(controller.position.maxScrollExtent,greaterThan(1000));
    expect(find.byTooltip('Jump to latest message'),findsNothing);
    controller.jumpTo(0);
    await t.pump();
    expect(find.byTooltip('Jump to latest message'),findsOneWidget);
    server.teamMessages.add({'id':'new-reply','role':'agy','text':'New reply while reading','attachments':<Object>[]});
    for(var i=0;i<25;i++){await t.pump(const Duration(milliseconds:50));}
    expect(controller.offset,0);
    expect(find.byTooltip('Jump to latest message'),findsOneWidget);
    await t.tap(find.byTooltip('Jump to latest message'));
    for(var i=0;i<10;i++){await t.pump(const Duration(milliseconds:50));}
    expect(controller.position.maxScrollExtent-controller.offset,lessThan(5));
    expect(find.byTooltip('Jump to latest message'),findsNothing);
    expect(t.takeException(),isNull);
    await t.pumpWidget(const SizedBox());c.dispose();await t.pump(const Duration(seconds:4));
  });
  testWidgets('Android keyboard image insertion sends an image-only message to AGY', (t) async {
    final server = FakeCodingServer();
    server.agents[2] = {
      'id': 'antigravity',
      'name': 'AGY',
      'available': true,
      'defaultModel': 'gemini-team',
      'models': [
        {'id': 'gemini-team', 'name': 'Gemini Team'},
      ],
    };
    final c = CodingController(
      clientFactory: (b) => CodingClient(b, client: server.client),
      loadEndpoint: () async => Uri.parse('https://dev-workstation.tail2a63a8.ts.net'),
      saveEndpoint: (_) async {},
    );
    await c.start();
    await t.pumpWidget(MaterialApp(home: TeamScreen(controller: c)));
    for (var i = 0; i < 8; i++) {
      await t.pump(const Duration(milliseconds: 50));
    }
    final image = base64Decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jYJkAAAAASUVORK5CYII=');
    final field = t.widget<TextField>(find.byType(TextField));
    field.contentInsertionConfiguration!.onContentInserted(KeyboardInsertedContent(mimeType: 'image/png', uri: 'content://clipboard/image', data: image));
    await t.pump();
    expect(find.text('pasted-image.png'), findsOneWidget);
    await t.tap(find.byTooltip('Send message'));
    for (var i = 0; i < 8; i++) {
      await t.pump(const Duration(milliseconds: 50));
    }
    final body = server.bodies['/api/teams']!.single;
    expect(body['prompt'], '');
    expect((body['attachments'] as List).single['mime'], 'image/png');
    expect(t.takeException(), isNull);
    await t.pumpWidget(const SizedBox());
    c.dispose();
    await t.pump(const Duration(seconds: 4));
  });
  test('clipboard image reads bytes and text paste still falls back normally', () async {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(
      ImageClipboard.channel,
      (call) async => call.method == 'clipboardImage'
          ? {
              'bytes': Uint8List.fromList([1, 2, 3]),
              'name': 'clip.png',
              'mime': 'image/png',
            }
          : null,
    );
    final f = await ImageClipboard.read();
    expect(f!.name, 'clip.png');
    expect(f.bytes, [1, 2, 3]);
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(ImageClipboard.channel, (call) async => null);
    var textPasted = false;
    await ImageClipboard.paste(onImage: (_) => fail('Unexpected image'), onError: (e) => fail(e), textPaste: () => textPasted = true);
    expect(textPasted, true);
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(ImageClipboard.channel, null);
  });
}
