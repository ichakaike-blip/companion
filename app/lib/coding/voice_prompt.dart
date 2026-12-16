import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:record/record.dart';

class VoicePrompt extends StatefulWidget {
  const VoicePrompt(this.call, {required this.onComplete, super.key});
  final void Function(String text, String? message) onComplete;
  final Future<Map<String, dynamic>> Function(Map<String, dynamic>) call;
  @override
  State<VoicePrompt> createState() => _VoicePromptState();
}

class _VoicePromptState extends State<VoicePrompt> with WidgetsBindingObserver {
  final recorder = AudioRecorder();
  final draft = TextEditingController();
  final buffer = BytesBuilder(copy: false);
  Timer? timer;
  String? id;
  String status = '';
  int seconds = 0, lastAudio = 0;

  final drained = Completer<void>();

  void tick(Timer _) {
    if (!listening) return;
    seconds = timer!.tick;
    if (seconds - lastAudio >= 6) {
      fail('No microphone audio. Check microphone access and try again.');
      return;
    }
    if (seconds >= 1795) {
      stop();
      return;
    }
    setState(
      () => status =
          'Listening · ${seconds ~/ 60}:${(seconds % 60).toString().padLeft(2, '0')}',
    );
  }

  void receive(Uint8List chunk) {
    if (closed) return;
    lastAudio = seconds;
    buffer.add(chunk);
    if (buffer.length >= 12800) flush();
  }

  Future<void> connect() async {
    final result = await call({'action': 'start'});
    id = result['id'] as String;
    if (closed) await cancel(id!);
  }

  bool listening = false, closed = false;
  int sequence = 0;
  Future<void> pending = Future.value();
  late final call = widget.call;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    start();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused && listening) {
      fail('Recording cancelled');
    }
  }

  Future<void> cancel(String token) async {
    try {
      await call({'action': 'cancel', 'id': token});
    } catch (_) {}
  }

  void cleanup() {
    if (closed) return;
    closed = true;
    timer?.cancel();
    unawaited(recorder.dispose());
    if (id != null) unawaited(cancel(id!));
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    cleanup();
    draft.dispose();
    super.dispose();
  }

  void fail(Object error) {
    if (closed) return;
    cleanup();
    if (mounted) widget.onComplete(draft.text, error.toString());
  }

  Future<void> start() async {
    try {
      if (!await recorder.hasPermission().timeout(
        const Duration(seconds: 30),
      )) {
        throw Exception('Microphone permission is required.');
      }
      if (closed) return;

      final stream = await recorder
          .startStream(
            const RecordConfig(
              encoder: AudioEncoder.pcm16bits,
              sampleRate: 16000,
              numChannels: 1,
            ),
          )
          .timeout(
            const Duration(seconds: 6),
            onTimeout: () => throw TimeoutException(
              'Microphone did not open. Check audio access.',
            ),
          );
      if (closed) return;

      setState(() {
        listening = true;
        status = 'Listening · 0:00';
      });
      pending = connect().timeout(const Duration(seconds: 10)).catchError(fail);
      stream.listen(
        receive,
        onError: fail,
        onDone: () {
          if (!drained.isCompleted) drained.complete();
          if (listening && !closed) stop();
        },
      );
      timer = Timer.periodic(const Duration(seconds: 1), tick);
    } catch (e) {
      fail(e);
    }
  }

  void flush() {
    if (buffer.isEmpty) return;
    final audio = base64Encode(buffer.takeBytes());
    pending = pending
        .then<void>((_) async {
          if (closed) return;
          final result = await call({
            'action': 'audio',
            'id': id,
            'audio': audio,
            'sequence': sequence++,
          });
          if (closed) return;
          final text = result['text'] as String;
          if (text.isNotEmpty && text != draft.text) {
            draft.text = text;
          }
        })
        .catchError(fail);
  }

  Future<void> stop() async {
    if (!listening) return;
    timer?.cancel();
    setState(() {
      listening = false;
      status = 'Transcribing…';
    });
    try {
      if (!drained.isCompleted) {
        await recorder.stop().timeout(const Duration(seconds: 3));
        await drained.future.timeout(
          const Duration(seconds: 1),
          onTimeout: () {},
        );
      }
      if (closed) return;
      flush();
      await pending.timeout(const Duration(seconds: 15));
      if (closed) return;
      final result = await call({'action': 'finish', 'id': id});
      if (closed) return;
      final transcript = result['transcript'] as String;
      id = null;
      cleanup();
      widget.onComplete(transcript, null);
    } catch (e) {
      fail(e);
    }
  }

  @override
  Widget build(BuildContext context) => Row(
    children: [
      IconButton(
        tooltip: 'Cancel recording',
        onPressed: () {
          cleanup();
          widget.onComplete('', null);
        },
        icon: const Icon(Icons.close),
      ),
      Expanded(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (status.isEmpty)
              const LinearProgressIndicator()
            else
              Text(status),
            ValueListenableBuilder<TextEditingValue>(
              valueListenable: draft,
              builder: (_, value, child) => Text(
                value.text,
                maxLines: 3,
                overflow: TextOverflow.ellipsis,
              ),
            ),
          ],
        ),
      ),
      IconButton(
        tooltip: 'Stop recording',
        onPressed: listening ? stop : null,
        icon: const Icon(Icons.stop_circle_outlined),
      ),
    ],
  );
}
