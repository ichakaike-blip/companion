import 'dart:async';
import 'package:flutter/material.dart';
import '../ui/theme.dart';
import 'client.dart';

String bedrockCost(Object? value) {
  final m = value is Map ? value : const {};
  if ((m['samples'] as num? ?? 0) == 0) return 'No tokens reported';
  final unpriced = (m['unpriced'] as num? ?? 0) > 0;
  return '${unpriced ? 'Known cost ' : ''}\$${(m['usd'] as num? ?? 0).toStringAsFixed(4)}${unpriced ? ' + unpriced usage' : ''}';
}

class TeamUsagePanel extends StatefulWidget {
  const TeamUsagePanel({super.key, required this.client, this.teamId});
  final CodingClient client;
  final String? teamId;
  @override
  State<TeamUsagePanel> createState() => _TeamUsagePanelState();
}

class _TeamUsagePanelState extends State<TeamUsagePanel> {
  Map<String, dynamic>? data;
  String? error;
  bool busy = false;
  Timer? timer;
  @override
  void initState() {
    super.initState();
    _load();
    timer = Timer.periodic(const Duration(seconds: 30), (_) {
      if (WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed &&
          (ModalRoute.of(context)?.isCurrent ?? false)) {
        _load();
      }
    });
  }

  @override
  void didUpdateWidget(covariant TeamUsagePanel old) {
    super.didUpdateWidget(old);
    if (old.teamId != widget.teamId || old.client != widget.client) _load();
  }

  @override
  void dispose() {
    timer?.cancel();
    super.dispose();
  }

  Future<void> _load({bool fresh = false}) async {
    if (busy) return;
    busy = true;
    final id = widget.teamId;
    try {
      final value = await widget.client.teamUsage(fresh: fresh, teamId: id);
      if (mounted && id == widget.teamId) {
        setState(() {
          data = value;
          error = null;
        });
      }
    } on CodingException catch (e) {
      if (mounted && id == widget.teamId) {
        setState(
          () => error = e.status == 404
              ? 'Team usage will connect after the backend update.'
              : e.message,
        );
      }
    } finally {
      busy = false;
      if (mounted) {
        setState(() {});
        if (id != widget.teamId) _load();
      }
    }
  }

  Map _map(Object? v) => v is Map ? v : const {};
  List<Map> get usage =>
      (data?['usage'] as List? ?? []).whereType<Map>().toList();
  String cost(Object? value) => bedrockCost(value);

  String percent(String id) {
    final a = usage.where((a) => a['agent'] == id).firstOrNull;
    final meters = (a?['meters'] as List? ?? []).whereType<Map>();
    return meters.isEmpty
        ? 'unavailable'
        : '${meters.first['usedPercent']}% used';
  }

  @override
  Widget build(BuildContext context) {
    final gpt = _map(data?['gpt']);
    return ExpansionTile(
      initiallyExpanded: true,
      tilePadding: EdgeInsets.zero,
      title: const Text(
        'Usage',
        style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600),
      ),
      subtitle: Text(
        data == null
            ? (error ?? 'Loading usage…')
            : 'GPT ${cost(gpt['month'])} · AGY ${percent('antigravity')} · Kiro ${percent('kiro')} · Cursor ${percent('cursor')}',
        maxLines: 2,
        overflow: TextOverflow.ellipsis,
        style: const TextStyle(fontSize: 11, color: Palette.secondary),
      ),
      children: [
        Align(
          alignment: Alignment.centerLeft,
          child: TextButton(
            onPressed: busy ? null : () => _load(fresh: true),
            child: Text(busy ? 'Refreshing…' : 'Refresh usage'),
          ),
        ),
        if (error != null)
          Text(
            error!,
            style: const TextStyle(fontSize: 12, color: Palette.secondary),
          ),
        if (data != null)
          Padding(
            padding: const EdgeInsets.all(12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text(
                  'GPT · Amazon Bedrock',
                  style: TextStyle(fontWeight: FontWeight.w600),
                ),
                Text('${cost(gpt['month'])} estimated this month (UTC)'),
                Text('Today: ${cost(gpt['today'])}'),
                if (gpt['conversation'] != null)
                  Text('This chat: ${cost(gpt['conversation'])}'),
                if ((gpt['unreportedJobs'] as num? ?? 0) > 0)
                  Text(
                    '${gpt['unreportedJobs']} GPT jobs have no token report.',
                  ),
                Text(
                  '${gpt['note'] ?? ''}',
                  style: const TextStyle(
                    fontSize: 11,
                    color: Palette.secondary,
                  ),
                ),
                for (final a in usage) ...[
                  const SizedBox(height: 18),
                  Text(
                    '${a['agent'] == 'kiro' ? 'Kiro' : a['agent'] == 'cursor' ? 'Cursor' : 'AGY'}${a['plan'] == null ? '' : ' · ${a['plan']}'}',
                    style: const TextStyle(fontWeight: FontWeight.w600),
                  ),
                  if (a['account'] != null)
                    Text(
                      '${a['account']}',
                      style: const TextStyle(fontSize: 11),
                    ),
                  if (a['ok'] != true)
                    Text('${a['error'] ?? 'Usage unavailable'}'),
                  for (final m
                      in (a['meters'] as List? ?? []).whereType<Map>()) ...[
                    const SizedBox(height: 8),
                    Text(
                      '${m['label']} · ${m['usedPercent'] ?? '—'}% used',
                      style: const TextStyle(fontSize: 12),
                    ),
                    if (m['usedPercent'] is num)
                      LinearProgressIndicator(
                        value: ((m['usedPercent'] as num) / 100).clamp(
                          0.0,
                          1.0,
                        ),
                      ),
                    if (m['detail'] != null)
                      Text(
                        '${m['detail']}',
                        style: const TextStyle(fontSize: 11),
                      ),
                    if (m['resetsAt'] != null)
                      Text(
                        'Resets ${DateTime.tryParse('${m['resetsAt']}')?.toLocal() ?? m['resetsAt']}',
                        style: const TextStyle(fontSize: 11),
                      ),
                  ],
                  if (a['note'] != null)
                    Text(
                      '${a['note']}',
                      style: const TextStyle(
                        fontSize: 11,
                        color: Palette.secondary,
                      ),
                    ),
                ],
              ],
            ),
          ),
      ],
    );
  }
}
