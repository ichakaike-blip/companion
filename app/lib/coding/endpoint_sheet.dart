import 'package:flutter/material.dart';

import '../ui/theme.dart';
import '../ui/widgets.dart';
import 'coding_widgets.dart';
import 'controller.dart';
import 'settings.dart';

/// Endpoint setting, live status and Tailscale help, as a bottom sheet.
Future<void> showEndpointSheet(BuildContext context, CodingController c) =>
    showFormSheet<void>(context, title: 'Coding connection', builder: (_) => EndpointForm(controller: c));

class EndpointForm extends StatefulWidget {
  const EndpointForm({super.key, required this.controller});
  final CodingController controller;
  @override
  State<EndpointForm> createState() => _EndpointFormState();
}

class _EndpointFormState extends State<EndpointForm> {
  late final _field = TextEditingController(text: widget.controller.endpoint?.toString() ?? CodingSettings.defaultEndpoint);
  String? _error;
  bool _busy = false;

  @override
  void dispose() {
    _field.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    final p = CodingSettings.parseEndpoint(_field.text);
    if (p.error != null) return setState(() => _error = p.error);
    setState(() => (_busy = true, _error = null));
    await widget.controller.setEndpoint(p.uri!);
    if (mounted) setState(() => _busy = false);
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: widget.controller,
    builder: (context, _) {
      final c = widget.controller;
      return Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          ConnectionLine(controller: c),
          const SizedBox(height: 16),
          Field(label: 'Endpoint', controller: _field, hint: CodingSettings.defaultEndpoint),
          if (_error != null) ...[const SizedBox(height: 6), Text(_error!, style: AppText.label.copyWith(color: errorRed))],
          const SizedBox(height: 12),
          PillButton('Save and connect', busy: _busy || c.conn == Conn.connecting, onTap: _save),
          const SizedBox(height: 8),
          PillButton(
            'Use default',
            primary: false,
            onTap: () => setState(() => (_field.text = CodingSettings.defaultEndpoint, _error = null)),
          ),
          const SizedBox(height: Space.section),
          const TailscaleHelp(),
        ],
      );
    },
  );
}

/// One line: dot + what the connection is doing.
class ConnectionLine extends StatelessWidget {
  const ConnectionLine({super.key, required this.controller});
  final CodingController controller;

  static String describe(CodingController c) => switch (c.conn) {
    Conn.idle => 'Not connected yet',
    Conn.connecting => 'Connecting…',
    Conn.connected => 'Connected as ${c.user?.display ?? 'owner'}',
    Conn.offline => 'Can\'t reach it. Is Tailscale on?',
    Conn.unauthorized =>
      c.healthOk == true ? 'Reached the service, but it didn\'t accept this device' : 'Not allowed: ${c.connError ?? ''}',
    Conn.error => 'Error: ${c.connError ?? 'unknown'}',
  };

  @override
  Widget build(BuildContext context) {
    final c = controller;
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(padding: const EdgeInsets.only(top: 5), child: StatusDot(statusColor(c.conn.name))),
        const SizedBox(width: 10),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(describe(c), style: AppText.bodyStrong),
              Text(c.endpoint?.host ?? '', style: AppText.label, maxLines: 1, overflow: TextOverflow.ellipsis),
            ],
          ),
        ),
      ],
    );
  }
}

class TailscaleHelp extends StatelessWidget {
  const TailscaleHelp({super.key});
  static const steps = [
    'Install the Tailscale app on this phone and sign in with the same account as the dev machine.',
    'Keep the Tailscale VPN switched on while you use Coding.',
    'The endpoint is the machine\'s Tailscale Serve HTTPS name, e.g. https://dev-workstation.tail2a63a8.ts.net.',
    'Tailscale tells the service who you are, so there is no password here. Tagged or shared devices carry no user, so they are refused.',
    'If it says it can\'t reach the service: open Tailscale, check the machine is online, and try again. If it is reached but refused, sign this phone in as the owner.',
  ];
  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      Text('Connecting through Tailscale', style: AppText.title),
      const SizedBox(height: 8),
      for (final (i, s) in steps.indexed)
        Padding(
          padding: const EdgeInsets.only(bottom: 8),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SizedBox(width: 22, child: Text('${i + 1}.', style: AppText.label)),
              Expanded(child: Text(s, style: AppText.label.copyWith(color: Palette.text))),
            ],
          ),
        ),
    ],
  );
}
