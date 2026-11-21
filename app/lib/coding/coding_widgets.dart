import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../ui/pressable.dart';
import '../ui/theme.dart';
import '../ui/widgets.dart';

/// Small pieces shared by the Coding screens, in the Companion style (grey tiles, black pills, Inter).

const errorRed = Color(0xFFB4233C);

TextStyle get mono => const TextStyle(fontFamily: 'monospace', fontSize: 12.5, height: 1.35, color: Palette.text);

Color statusColor(String s) => switch (s) {
  'completed' || 'approved' || 'remembered' || 'connected' || 'live' || 'ok' || 'done' || 'success' => Palette.done,
  'running' || 'queued' || 'pending' || 'connecting' || 'reconnecting' || 'loading' => Palette.progress,
  'failed' || 'denied' || 'error' || 'offline' || 'unauthorized' || 'interrupted' => Palette.alert,
  _ => Palette.tertiary,
};

class StatusDot extends StatelessWidget {
  const StatusDot(this.color, {super.key, this.size = 10});
  final Color color;
  final double size;
  @override
  Widget build(BuildContext context) => Container(
    width: size,
    height: size,
    decoration: BoxDecoration(color: color, shape: BoxShape.circle),
  );
}

/// Pill with a dot and a word, e.g. "● running".
class StatusChip extends StatelessWidget {
  const StatusChip(this.status, {super.key});
  final String status;
  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
    decoration: BoxDecoration(color: Palette.page, borderRadius: BorderRadius.circular(Radii.pill)),
    child: Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        StatusDot(statusColor(status), size: 8),
        const SizedBox(width: 6),
        Text(status.isEmpty ? 'unknown' : status, style: AppText.caption.copyWith(color: Palette.text)),
      ],
    ),
  );
}

/// "Label / value ›" row that opens a picker.
class PickerRow extends StatelessWidget {
  const PickerRow({super.key, required this.label, required this.value, this.onTap, this.note});
  final String label;
  final String value;
  final String? note;
  final VoidCallback? onTap;
  @override
  Widget build(BuildContext context) => Pressable(
    onTap: onTap,
    semanticLabel: '$label: $value',
    child: Container(
      constraints: const BoxConstraints(minHeight: 56),
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
      decoration: BoxDecoration(color: Palette.page, borderRadius: BorderRadius.circular(Radii.tile)),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(label, style: AppText.caption),
                const SizedBox(height: 3),
                Text(value, style: AppText.bodyStrong, maxLines: 1, overflow: TextOverflow.ellipsis),
                if (note != null) Text(note!, style: AppText.label, maxLines: 2, overflow: TextOverflow.ellipsis),
              ],
            ),
          ),
          const Icon(Icons.expand_more_rounded, color: Palette.secondary),
        ],
      ),
    ),
  );
}

class PickOption<T> {
  const PickOption(this.value, this.label, {this.note, this.enabled = true});
  final T value;
  final String label;
  final String? note;
  final bool enabled;
}

/// Bottom sheet list; returns the chosen value, or null if dismissed.
Future<T?> showPicker<T>(BuildContext context, {required String title, required List<PickOption<T>> options, T? selected}) =>
    showFormSheet<T>(
      context,
      title: title,
      builder: (ctx) => Column(
        children: [
          for (final o in options)
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: Pressable(
                onTap: o.enabled
                    ? () {
                        HapticFeedback.selectionClick();
                        Navigator.of(ctx).pop(o.value);
                      }
                    : null,
                selected: o.value == selected,
                semanticLabel: o.label,
                child: Opacity(
                  opacity: o.enabled ? 1 : 0.45,
                  child: Container(
                    width: double.infinity,
                    constraints: const BoxConstraints(minHeight: 52),
                    padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
                    decoration: BoxDecoration(
                      color: o.value == selected ? Palette.text : Palette.surface,
                      borderRadius: BorderRadius.circular(Radii.tile),
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisAlignment: MainAxisAlignment.center,
                      children: [
                        Text(o.label, style: AppText.bodyStrong.copyWith(color: o.value == selected ? Palette.page : Palette.text)),
                        if (o.note != null)
                          Text(o.note!, style: AppText.label.copyWith(color: o.value == selected ? Palette.surfacePressed : Palette.secondary)),
                      ],
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );

/// "just now", "5 min ago", "3 h ago", or a short date.
String ago(DateTime? t, [DateTime? now]) {
  if (t == null) return '';
  final d = (now ?? DateTime.now()).difference(t.toLocal());
  if (d.inMinutes < 1) return 'just now';
  if (d.inMinutes < 60) return '${d.inMinutes} min ago';
  if (d.inHours < 24) return '${d.inHours} h ago';
  return shortDate(isoDay(t.toLocal()));
}

/// Monospace block that scrolls sideways for long lines and can be selected/copied.
class CodeBlock extends StatelessWidget {
  const CodeBlock(this.text, {super.key, this.lineColor});
  final String text;

  /// Optional per-line background (diff +/-).
  final Color? Function(String line)? lineColor;
  @override
  Widget build(BuildContext context) {
    final lines = text.split('\n');
    return Container(
      width: double.infinity,
      decoration: BoxDecoration(color: Palette.surface, borderRadius: BorderRadius.circular(Radii.tile)),
      padding: const EdgeInsets.symmetric(vertical: 12),
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.symmetric(horizontal: 14),
        child: SelectionArea(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              for (final l in lines)
                Container(color: lineColor?.call(l), child: Text(l.isEmpty ? ' ' : l, style: mono, softWrap: false)),
            ],
          ),
        ),
      ),
    );
  }
}
