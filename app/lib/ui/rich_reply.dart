import 'package:flutter/material.dart';

/// Renders the small Markdown subset Ichaka's replies use: **bold**, headings, bullet and numbered
/// lists, `code` and [links](url) (shown as their text). Anything else shows as plain text.
class RichReply extends StatelessWidget {
  const RichReply(this.text, {super.key, required this.style});
  final String text;
  final TextStyle style;

  @override
  Widget build(BuildContext context) {
    final lines = text.replaceAll('\r', '').split('\n');
    final children = <Widget>[];
    for (int i = 0; i < lines.length; i++) {
      final line = lines[i].trimRight();
      if (line.startsWith('```')) {
        final block = <String>[];
        while (++i < lines.length && !lines[i].startsWith('```')) {
          block.add(lines[i]);
        }
        children.add(
          Container(
            margin: const EdgeInsets.symmetric(vertical: 8),
            padding: const EdgeInsets.all(12),
            width: double.infinity,
            decoration: BoxDecoration(
              color: const Color(0xff202c2a),
              borderRadius: BorderRadius.circular(12),
            ),
            child: SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: Text(
                block.join('\n'),
                style: style.copyWith(
                  color: Colors.white,
                  fontFamily: 'monospace',
                  fontSize: 13,
                ),
              ),
            ),
          ),
        );
        continue;
      }
      if (line.contains('|') &&
          i + 1 < lines.length &&
          lines[i + 1].contains('|')) {
        final rules = _cells(lines[i + 1]);
        final header = _cells(line);
        if (rules.isNotEmpty &&
            rules.length == header.length &&
            rules.every((r) => RegExp(r'^:?-+:?$').hasMatch(r))) {
          final rows = [header];
          i++;
          while (i + 1 < lines.length &&
              lines[i + 1].contains('|') &&
              !lines[i + 1].startsWith('```')) {
            final row = _cells(lines[i + 1]);
            if (row.length != rules.length &&
                !lines[i + 1].trimLeft().startsWith('|')) {
              break;
            }
            rows.add(row);
            i++;
          }
          children.add(_table(rows, rules));
          continue;
        }
      }
      if (line.trim().isEmpty) {
        if (children.isNotEmpty) children.add(const SizedBox(height: 6));
        continue;
      }
      if (RegExp(r'^\s*(---+|\*\*\*+)\s*$').hasMatch(line)) {
        continue; // horizontal rules
      }
      final heading = RegExp(r'^\s*#{1,6}\s+(.*)$').firstMatch(line);
      final bullet = RegExp(r'^(\s*)[-*•]\s+(.*)$').firstMatch(line);
      final numbered = RegExp(r'^(\s*)(\d+[.)])\s+(.*)$').firstMatch(line);
      if (heading != null) {
        children.add(
          Text.rich(
            TextSpan(
              children: _inline(
                heading[1]!,
                style.copyWith(
                  fontSize: (style.fontSize ?? 16) + 2,
                  fontWeight: FontWeight.w700,
                ),
              ),
            ),
            style: style,
          ),
        );
      } else if (bullet != null || numbered != null) {
        final indent =
            ((bullet?[1] ?? numbered?[1])!.length / 2).clamp(0, 3) * 12.0;
        final marker = bullet != null ? '•' : numbered![2]!;
        final body = bullet?[2] ?? numbered![3]!;
        children.add(
          Padding(
            padding: EdgeInsets.only(left: indent, top: 2),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                SizedBox(
                  width: marker.length > 2 ? 26 : 18,
                  child: Text(marker, style: style),
                ),
                Expanded(
                  child: Text.rich(
                    TextSpan(children: _inline(body, style)),
                    style: style,
                  ),
                ),
              ],
            ),
          ),
        );
      } else {
        children.add(
          Text.rich(TextSpan(children: _inline(line, style)), style: style),
        );
      }
    }
    return SelectionArea(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: children,
      ),
    );
  }

  List<String> _cells(String line) {
    final parts = [''];
    bool code = false;
    for (final ch in line.trim().split('')) {
      if (ch == '|' && parts.last.endsWith('\\')) {
        parts.last = '${parts.last.substring(0, parts.last.length - 1)}|';
      } else if (ch == '|' && !code) {
        parts.add('');
      } else {
        if (ch == '`') code = !code;
        parts.last += ch;
      }
    }
    if (parts.first.isEmpty) parts.removeAt(0);
    if (parts.isNotEmpty && parts.last.isEmpty) parts.removeLast();
    return parts.map((v) => v.trim()).toList();
  }

  Widget _table(List<List<String>> rows, List<String> rules) {
    const edge = Color(0xffdbe3df);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 10),
      child: LayoutBuilder(
        builder: (context, box) {
          final available = box.hasBoundedWidth ? box.maxWidth : 600.0;
          final minWidth = rules.length > 2 ? rules.length * 140.0 : 0.0;
          return ClipRRect(
            borderRadius: BorderRadius.circular(10),
            child: SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: SizedBox(
                width: available < minWidth ? minWidth : available,
                child: Table(
                  border: TableBorder.all(
                    color: edge,
                    borderRadius: BorderRadius.circular(10),
                  ),
                  children: [
                    for (int i = 0; i < rows.length; i++)
                      TableRow(
                        decoration: BoxDecoration(
                          color: i == 0
                              ? const Color(0xffe9f2ef)
                              : i.isEven
                              ? const Color(0xfff7faf9)
                              : Colors.white,
                        ),
                        children: [
                          for (int j = 0; j < rules.length; j++)
                            Padding(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 11,
                                vertical: 10,
                              ),
                              child: Semantics(
                                header: i == 0,
                                child: Text.rich(
                                  TextSpan(
                                    children: _inline(
                                      j < rows[i].length ? rows[i][j] : '',
                                      style.copyWith(
                                        fontSize: 14,
                                        height: 1.45,
                                        color: const Color(0xff20332f),
                                        fontWeight: i == 0
                                            ? FontWeight.w600
                                            : FontWeight.w400,
                                      ),
                                    ),
                                  ),
                                  textAlign: rules[j].endsWith(':')
                                      ? (rules[j].startsWith(':')
                                            ? TextAlign.center
                                            : TextAlign.right)
                                      : TextAlign.left,
                                ),
                              ),
                            ),
                        ],
                      ),
                  ],
                ),
              ),
            ),
          );
        },
      ),
    );
  }

  static final _token = RegExp(
    r'\*\*(.+?)\*\*|__(.+?)__|`([^`]+)`|\[([^\]]+)\]\([^)]+\)|(?<![*\w])\*([^*\n]+)\*(?!\*)',
  );

  List<InlineSpan> _inline(String s, TextStyle base) {
    final spans = <InlineSpan>[];
    var i = 0;
    for (final m in _token.allMatches(s)) {
      if (m.start > i) {
        spans.add(TextSpan(text: s.substring(i, m.start), style: base));
      }
      if (m[1] != null || m[2] != null) {
        spans.add(
          TextSpan(
            text: m[1] ?? m[2],
            style: base.copyWith(fontWeight: FontWeight.w600),
          ),
        );
      } else if (m[3] != null) {
        spans.add(
          TextSpan(
            text: m[3],
            style: base.copyWith(fontFamily: 'monospace'),
          ),
        );
      } else if (m[4] != null) {
        spans.add(
          TextSpan(
            text: m[4],
            style: base.copyWith(decoration: TextDecoration.underline),
          ),
        );
      } else {
        spans.add(
          TextSpan(
            text: m[5],
            style: base.copyWith(fontStyle: FontStyle.italic),
          ),
        );
      }
      i = m.end;
    }
    if (i < s.length) spans.add(TextSpan(text: s.substring(i), style: base));
    return spans;
  }
}
