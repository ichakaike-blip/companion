import 'dart:async';
import 'dart:convert';

/// One server-sent event.
class SseMessage {
  const SseMessage({required this.event, required this.data, this.id});
  final String event;
  final String data;
  final String? id;
}

/// Incremental parser for `text/event-stream` (WHATWG rules: `field: value` lines, blank line ends an event,
/// `:` lines are comments/heartbeats, multiple `data:` lines join with `\n`). Chunks may split anywhere.
class SseParser {
  final _buf = StringBuffer();
  String _event = '';
  final _data = <String>[];
  String? _id;
  bool _sawCr = false;

  /// Feeds decoded text; returns the events completed by it.
  List<SseMessage> add(String chunk) {
    final out = <SseMessage>[];
    for (var i = 0; i < chunk.length; i++) {
      final c = chunk[i];
      if (c == '\n' && _sawCr) {
        _sawCr = false; // second half of CRLF
        continue;
      }
      _sawCr = c == '\r';
      if (c == '\n' || c == '\r') {
        final m = _line(_buf.toString());
        if (m != null) out.add(m);
        _buf.clear();
      } else {
        _buf.write(c);
      }
    }
    return out;
  }

  SseMessage? _line(String line) {
    if (line.isEmpty) {
      if (_data.isEmpty) {
        _event = '';
        return null;
      }
      final m = SseMessage(event: _event.isEmpty ? 'message' : _event, data: _data.join('\n'), id: _id);
      _event = '';
      _data.clear();
      return m;
    }
    if (line.startsWith(':')) return null;
    final colon = line.indexOf(':');
    final field = colon < 0 ? line : line.substring(0, colon);
    var value = colon < 0 ? '' : line.substring(colon + 1);
    if (value.startsWith(' ')) value = value.substring(1);
    switch (field) {
      case 'event':
        _event = value;
      case 'data':
        _data.add(value);
      case 'id':
        if (!value.contains('\u0000')) _id = value;
    }
    return null;
  }
}

/// Bytes -> SSE messages. Emits a `null` for every chunk received too (including heartbeats), so callers
/// can run an idle watchdog; skip the nulls if not needed.
// Built from transform/expand rather than async*, so cancelling the result also cancels the byte stream
// (an async* generator parked in `await for` keeps its source subscription, which would leak the connection).
Stream<SseMessage?> parseSse(Stream<List<int>> bytes) {
  final parser = SseParser();
  return bytes.transform(const Utf8Decoder(allowMalformed: true)).expand((text) => <SseMessage?>[null, ...parser.add(text)]);
}
