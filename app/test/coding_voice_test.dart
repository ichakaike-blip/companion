import 'dart:async';
import 'dart:typed_data';
import 'package:companion/coding/voice_prompt.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:record/record.dart';

class _Mic extends RecordPlatform {
  final chunks = StreamController<Uint8List>();
  @override
  Future<void> create(String recorderId) async {}
  @override
  Future<bool> hasPermission(String recorderId, {bool request = true}) async =>
      true;
  @override
  Stream<RecordState> onStateChanged(String recorderId) => const Stream.empty();
  @override
  Future<Stream<Uint8List>> startStream(
    String recorderId,
    RecordConfig config,
  ) async => chunks.stream;
  @override
  Future<String?> stop(String recorderId) async {
    await chunks.close();
    return null;
  }

  @override
  Future<void> dispose(String recorderId) async {}
  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  testWidgets(
    'records before connection and keeps recording through silence until Stop returns the original transcript',
    (tester) async {
      final saved = RecordPlatform.instance;
      addTearDown(() => RecordPlatform.instance = saved);
      final mic = _Mic();
      RecordPlatform.instance = mic;
      final started = Completer<Map<String, dynamic>>();
      final results = <String>[];
      final actions = <String>[];
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: VoicePrompt(
              (body) async {
                actions.add(body['action']);
                if (body['action'] == 'start') return started.future;
                if (body['action'] == 'audio') return {'text': 'um fix it'};
                return {'prompt': 'Fix it.', 'transcript': 'um fix it'};
              },
              onComplete: (text, error) {
                results.add(text);
              },
            ),
          ),
        ),
      );
      await tester.pump();
      expect(mic.chunks.hasListener, isTrue);
      mic.chunks.add(Uint8List(12800));
      await tester.pump();
      expect(actions, ['start']);
      started.complete({'id': '1'});
      await tester.pump();
      for (int i = 0; i < 12; i++) {
        mic.chunks.add(Uint8List(12800));
        await tester.pump(const Duration(seconds: 1));
      }
      await tester.pump();
      expect(results, isEmpty);
      expect(actions, isNot(contains('finish')));
      await tester.tap(find.byTooltip('Stop recording'));
      await tester.pump();
      expect(results, ['um fix it']);
      expect(actions.last, 'finish');
    },
  );
}
