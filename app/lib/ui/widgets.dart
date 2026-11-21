import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../data/api.dart';
import 'pressable.dart';
import 'theme.dart';

/// Shared pieces for the Move, Meals and Goals pages, in the same style as Today and Money.

/// Big page title with optional trailing widget.
class PageTitle extends StatelessWidget {
  const PageTitle(this.title, {super.key, this.trailing});
  final String title;
  final Widget? trailing;
  @override
  Widget build(BuildContext context) => Row(
    children: [
      Expanded(child: Text(title, style: AppText.headline)),
      ?trailing,
    ],
  );
}

/// Pastel yellow card for the page's main number.
class HeroCard extends StatelessWidget {
  const HeroCard({super.key, required this.child, this.onTap, this.color = Palette.accent});
  final Widget child;
  final VoidCallback? onTap;
  final Color color;
  @override
  Widget build(BuildContext context) {
    final card = Container(
      width: double.infinity,
      padding: const EdgeInsets.all(20),
      decoration: BoxDecoration(color: color, borderRadius: BorderRadius.circular(Radii.hero)),
      child: child,
    );
    return onTap == null ? card : Pressable(onTap: onTap, child: card);
  }
}

/// Grey card for secondary content.
class SurfaceCard extends StatelessWidget {
  const SurfaceCard({super.key, required this.child, this.onTap, this.padding = const EdgeInsets.all(16)});
  final Widget child;
  final VoidCallback? onTap;
  final EdgeInsets padding;
  @override
  Widget build(BuildContext context) {
    final card = Container(
      width: double.infinity,
      padding: padding,
      decoration: BoxDecoration(color: Palette.surface, borderRadius: BorderRadius.circular(Radii.tile)),
      child: child,
    );
    return onTap == null ? card : Pressable(onTap: onTap, child: card);
  }
}

/// Rounded progress bar. [fraction] 0..1.
class Bar extends StatelessWidget {
  const Bar(this.fraction, {super.key, this.color = Palette.text, this.track = Palette.page, this.height = 8});
  final double fraction;
  final Color color;
  final Color track;
  final double height;
  @override
  Widget build(BuildContext context) => ClipRRect(
    borderRadius: BorderRadius.circular(Radii.pill),
    child: SizedBox(
      height: height,
      child: Stack(
        children: [
          Positioned.fill(child: ColoredBox(color: track)),
          FractionallySizedBox(
            widthFactor: fraction.clamp(0, 1).toDouble(),
            child: ColoredBox(color: color),
          ),
        ],
      ),
    ),
  );
}

/// Black pill (primary) or grey pill (secondary) button, full width by default.
class PillButton extends StatelessWidget {
  const PillButton(this.label, {super.key, required this.onTap, this.primary = true, this.icon, this.busy = false});
  final String label;
  final VoidCallback? onTap;
  final bool primary;
  final IconData? icon;
  final bool busy;
  @override
  Widget build(BuildContext context) {
    final fg = primary ? Palette.page : Palette.text;
    return Pressable(
      onTap: busy || onTap == null
          ? null
          : () {
              HapticFeedback.lightImpact();
              onTap!();
            },
      semanticLabel: label,
      child: AnimatedOpacity(
        opacity: onTap == null ? 0.4 : 1,
        duration: const Duration(milliseconds: 150),
        child: Container(
          constraints: const BoxConstraints(minHeight: 52),
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
          alignment: Alignment.center,
          decoration: BoxDecoration(color: primary ? Palette.text : Palette.surface, borderRadius: BorderRadius.circular(Radii.pill)),
          child: busy
              ? SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2, color: fg))
              : Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    if (icon != null) ...[Icon(icon, size: 20, color: fg), const SizedBox(width: 8)],
                    Flexible(
                      child: Text(
                        label,
                        style: AppText.bodyStrong.copyWith(color: fg),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                  ],
                ),
        ),
      ),
    );
  }
}

/// Small label above a value, e.g. "Last week" / "-0.5 kg".
class Stat extends StatelessWidget {
  const Stat(this.label, this.value, {super.key, this.sub});
  final String label;
  final String value;
  final String? sub;
  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      Text(label, style: AppText.caption),
      const SizedBox(height: 6),
      FittedBox(
        fit: BoxFit.scaleDown,
        alignment: Alignment.centerLeft,
        child: Text(value, style: AppText.number),
      ),
      if (sub != null) ...[const SizedBox(height: 2), Text(sub!, style: AppText.label, maxLines: 2)],
    ],
  );
}

/// Row of choice pills (one selected).
class ChoicePills<T> extends StatelessWidget {
  const ChoicePills({super.key, required this.options, required this.value, required this.onChanged});
  final Map<T, String> options;
  final T value;
  final ValueChanged<T> onChanged;
  @override
  Widget build(BuildContext context) => Wrap(
    spacing: 8,
    runSpacing: 8,
    children: [
      for (final e in options.entries)
        Pressable(
          onTap: () {
            HapticFeedback.selectionClick();
            onChanged(e.key);
          },
          selected: e.key == value,
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 9),
            decoration: BoxDecoration(
              color: e.key == value ? Palette.text : Palette.surface,
              borderRadius: BorderRadius.circular(Radii.pill),
            ),
            child: Text(
              e.value,
              style: AppText.label.copyWith(color: e.key == value ? Palette.page : Palette.text, fontWeight: FontWeight.w500),
            ),
          ),
        ),
    ],
  );
}

/// A labelled text field.
class Field extends StatelessWidget {
  const Field({super.key, required this.label, required this.controller, this.hint, this.number = false, this.autofocus = false});
  final String label;
  final TextEditingController controller;
  final String? hint;
  final bool number;
  final bool autofocus;
  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      Text(label, style: AppText.caption),
      const SizedBox(height: 6),
      TextField(
        controller: controller,
        autofocus: autofocus,
        keyboardType: number ? const TextInputType.numberWithOptions(decimal: true) : TextInputType.text,
        style: AppText.body.copyWith(fontSize: 16),
        decoration: InputDecoration(hintText: hint),
      ),
    ],
  );
}

/// Bottom sheet with a title, scrollable content and the keyboard pushing it up.
Future<T?> showFormSheet<T>(BuildContext context, {required String title, required Widget Function(BuildContext) builder}) =>
    showModalBottomSheet<T>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Palette.page,
      shape: const RoundedRectangleBorder(borderRadius: BorderRadius.vertical(top: Radius.circular(Radii.hero))),
      builder: (ctx) => Padding(
        padding: EdgeInsets.only(bottom: MediaQuery.of(ctx).viewInsets.bottom),
        child: SafeArea(
          top: false,
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(Space.page, 12, Space.page, 16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Center(
                  child: Container(
                    width: 36,
                    height: 4,
                    decoration: BoxDecoration(color: Palette.surfacePressed, borderRadius: BorderRadius.circular(2)),
                  ),
                ),
                const SizedBox(height: 16),
                Text(title, style: AppText.title),
                const SizedBox(height: 16),
                builder(ctx),
              ],
            ),
          ),
        ),
      ),
    );

/// "1,234" for whole numbers.
String grouped(num n) {
  final s = n.round().abs().toString();
  final b = StringBuffer(n < 0 ? '-' : '');
  for (var i = 0; i < s.length; i++) {
    if (i > 0 && (s.length - i) % 3 == 0) b.write(',');
    b.write(s[i]);
  }
  return b.toString();
}

/// "Sun 15 Nov" from YYYY-MM-DD.
String shortDate(String iso) {
  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  final d = DateTime.tryParse(iso);
  if (d == null) return iso;
  return '${days[d.weekday - 1]} ${d.day} ${months[d.month - 1]}';
}

String isoDay(DateTime d) => '${d.year}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';

/// Pull-to-refresh page body with the standard padding.
class PageList extends StatelessWidget {
  const PageList({super.key, required this.onRefresh, required this.children, this.topGap = 12});
  final Future<void> Function() onRefresh;
  final List<Widget> children;
  final double topGap;
  @override
  Widget build(BuildContext context) => RefreshIndicator(
    color: Palette.text,
    onRefresh: onRefresh,
    child: ListView(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: EdgeInsets.fromLTRB(Space.page, MediaQuery.of(context).padding.top + topGap, Space.page, 140),
      children: children,
    ),
  );
}

/// Fields + a save button that shows the error inline and closes the sheet on success.
class SaveForm extends StatefulWidget {
  const SaveForm({super.key, required this.fields, required this.action, required this.onSave, this.secondary});
  final List<Widget> fields;
  final String action;

  /// Returns an error message, or null when saved.
  final Future<String?> Function() onSave;

  /// Optional second button under the main one (e.g. Delete).
  final Widget? secondary;
  @override
  State<SaveForm> createState() => _SaveFormState();
}

class _SaveFormState extends State<SaveForm> {
  bool _busy = false;
  String? _error;
  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      ...widget.fields,
      const SizedBox(height: 16),
      if (_error != null)
        Padding(
          padding: const EdgeInsets.only(bottom: 8),
          child: Text(_error!, style: AppText.label.copyWith(color: const Color(0xFFB4233C))),
        ),
      PillButton(
        widget.action,
        busy: _busy,
        onTap: () async {
          setState(() => (_busy = true, _error = null));
          String? err;
          try {
            err = await widget.onSave();
          } catch (e) {
            err = e is ApiException ? e.message : 'Couldn\'t save. Check your connection.';
          }
          if (!context.mounted) return;
          if (err == null) {
            Navigator.of(context).pop();
          } else {
            setState(() => (_busy = false, _error = err));
          }
        },
      ),
      if (widget.secondary != null) ...[const SizedBox(height: 10), widget.secondary!],
    ],
  );
}
