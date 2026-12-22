import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../ui/pressable.dart';
import '../ui/theme.dart';
import '../ui/widgets.dart';
import 'client.dart';
import 'coding_widgets.dart';
import 'controller.dart';
import 'team_usage_panel.dart';
import 'endpoint_sheet.dart';
import 'models.dart';
import 'results_screen.dart';
import 'session_screen.dart';
import 'team_screen.dart';

/// The Coding tab: connection status, project/agent/model picker, new session, results and session history.
class CodingScreen extends StatefulWidget {
  const CodingScreen({super.key, this.controller});

  /// Injected in tests; otherwise the screen makes and owns one.
  final CodingController? controller;
  @override
  State<CodingScreen> createState() => CodingScreenState();
}

class CodingScreenState extends State<CodingScreen> with WidgetsBindingObserver {
  late final CodingController c = widget.controller ?? CodingController();
  final _title = TextEditingController();
  bool _worktree = false;
  bool _creating = false;
  String? _createError;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    c.start();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _title.dispose();
    if (widget.controller == null) c.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused) c.pause();
    if (state == AppLifecycleState.resumed) c.resume();
  }

  /// Called by the shell when the tab is opened again.
  Future<void> load() => c.refresh();

  Future<void> _create() async {
    setState(() => (_creating = true, _createError = null));
    try {
      final s = await c.createSession(title: _title.text, worktree: _worktree);
      if (!mounted) return;
      _title.clear();
      setState(() => _creating = false);
      _openSession(s);
    } on CodingException catch (e) {
      if (mounted) setState(() => (_creating = false, _createError = e.message));
    }
  }

  Future<void> _openSession(Session s) async {
    final state = c.openSession(s.id);
    await Navigator.of(context).push(MaterialPageRoute(builder: (_) => SessionScreen(state: state, controller: c)));
    if (c.open == state) await c.closeSession();
  }

  Future<void> _newProject() async {
    final created = await showModalBottomSheet<String>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      backgroundColor: Palette.page,
      builder: (ctx) => _NewProjectSheet(controller: c),
    );
    if (created != null && mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(created)));
  }

  Future<void> _pickProject() async {
    final v = await showPicker<String>(
      context,
      title: 'Project',
      selected: c.projectId,
      options: [
        for (final p in c.projects)
          PickOption(p.id, p.name, note: [p.branch, if (p.dirty) 'uncommitted changes', if (p.external) 'external', ?p.reason].whereType<String>().join(' · ')),
      ],
    );
    if (v != null) c.pickProject(v);
  }

  Future<void> _pickAgent() async {
    final v = await showPicker<String>(
      context,
      title: 'Agent',
      selected: c.agentId,
      options: [for (final a in c.agents) PickOption(a.id, a.name, enabled: a.available, note: a.available ? null : (a.reason ?? 'Not available'))],
    );
    if (v != null) c.pickAgent(v);
  }

  Future<void> _pickModel() async {
    final a = c.agent;
    if (a == null) return;
    final v = await showPicker<String>(
      context,
      title: '${a.name} model',
      selected: c.modelId,
      options: [for (final m in a.models) PickOption(m.id, m.name, note: m.id == a.defaultModel ? 'Default' : null)],
    );
    if (v != null) c.pickModel(v);
  }

  Future<void> _pickMode() async {
    final v = await showPicker<PermissionMode>(
      context,
      title: 'Permission mode',
      selected: c.mode,
      options: [for (final m in PermissionMode.values) PickOption(m, m.label, note: m.explain)],
    );
    if (v != null) c.pickMode(v);
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: c,
    builder: (context, _) {
      final connected = c.conn == Conn.connected;
      return PageList(
        onRefresh: c.refresh,
        children: [
          PageTitle(
            'Coding',
            trailing: RoundIconButton(icon: Icons.tune_rounded, label: 'Coding connection', onTap: () => showEndpointSheet(context, c)),
          ),
          const SizedBox(height: 16),
          _status(),
          if (connected) ...[const SizedBox(height: Space.gap), _teamCard(), const SizedBox(height: Space.gap), _newSession(), const SizedBox(height: Space.gap), _resultsCard(), ..._history(), const SizedBox(height: Space.gap), _usageCard()],
        ],
      );
    },
  );

  Widget _teamCard() => SurfaceCard(
    onTap: () => Navigator.of(context).push(MaterialPageRoute(builder: (_) => TeamScreen(controller: c))),
    child: const Row(children:[
      Icon(Icons.groups_outlined,color:Color(0xff146957)),
      SizedBox(width:12),
      Expanded(child:Column(crossAxisAlignment:CrossAxisAlignment.start,children:[
        Text('Team',style:TextStyle(fontSize:18,fontWeight:FontWeight.w600)),
        Text('AGY · Kiro or Cursor · Codex'),
      ])),
      Icon(Icons.chevron_right),
    ]),
  );

  Widget _status() {
    final connected = c.conn == Conn.connected;
    return SurfaceCard(
      onTap: () => showEndpointSheet(context, c),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          ConnectionLine(controller: c),
          if (!connected && c.conn != Conn.connecting) ...[
            const SizedBox(height: 12),
            if (c.conn == Conn.offline)
              Text('Turn on Tailscale on this phone, then retry. Tap here for setup help.', style: AppText.label)
            else if (c.connError != null)
              Text(c.connError!, style: AppText.label.copyWith(color: errorRed)),
            const SizedBox(height: 12),
            PillButton('Retry', icon: Icons.refresh_rounded, onTap: c.connect),
          ],
        ],
      ),
    );
  }

  Widget _newSession() {
    final a = c.agent;
    final p = c.project;
    final ready = p != null && a != null && a.available && c.modelId != null;
    return SurfaceCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('New session', style: AppText.title),
          const SizedBox(height: 12),
          PickerRow(
            label: 'Project',
            value: p?.name ?? (c.projects.isEmpty ? 'No projects on the server' : 'Pick a project'),
            note: p == null ? null : [p.branch, if (p.dirty) 'uncommitted changes', ?p.reason].whereType<String>().join(' · '),
            onTap: c.projects.isEmpty ? null : _pickProject,
          ),
          Align(
            alignment: Alignment.centerRight,
            child: TextButton.icon(
              onPressed: _newProject,
              icon: const Icon(Icons.create_new_folder_outlined, size: 18),
              label: const Text('New project'),
              style: TextButton.styleFrom(foregroundColor: Palette.text, minimumSize: const Size(44, 44)),
            ),
          ),
          const SizedBox(height: 8),
          PickerRow(
            label: 'Agent',
            value: a?.name ?? 'No agents',
            note: a != null && !a.available ? (a.reason ?? 'Not available') : null,
            onTap: c.agents.isEmpty ? null : _pickAgent,
          ),
          const SizedBox(height: 8),
          PickerRow(label: 'Model', value: a == null || c.modelId == null ? '—' : a.modelName(c.modelId!), onTap: a == null ? null : _pickModel),
          const SizedBox(height: 8),
          PickerRow(label: 'Permissions', value: c.mode.label, onTap: _pickMode),
          const SizedBox(height: 8),
          TextField(
            controller: _title,
            style: AppText.body.copyWith(fontSize: 16),
            decoration: const InputDecoration(hintText: 'Title (optional)', fillColor: Palette.page),
          ),
          const SizedBox(height: 4),
          MergeSemantics(
            child: Row(
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text('Separate worktree', style: AppText.bodyStrong),
                      Text('Work on a new branch, away from your checkout', style: AppText.label),
                    ],
                  ),
                ),
                Switch(
                  value: _worktree,
                  activeTrackColor: Palette.text,
                  onChanged: (v) {
                    HapticFeedback.selectionClick();
                    setState(() => _worktree = v);
                  },
                ),
              ],
            ),
          ),
          const SizedBox(height: 8),
          if (_createError != null) Padding(padding: const EdgeInsets.only(bottom: 8), child: Text(_createError!, style: AppText.label.copyWith(color: errorRed))),
          PillButton('Start session', icon: Icons.play_arrow_rounded, busy: _creating, onTap: ready ? _create : null),
        ],
      ),
    );
  }

  static const _months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  String _when(DateTime d) {
    final l = d.toLocal();
    final left = l.difference(DateTime.now());
    if (left.inMinutes < 60 && !left.isNegative) return 'in ${left.inMinutes} min';
    if (left.inHours < 24 && !left.isNegative) return 'in ${left.inHours} h';
    return '${l.day} ${_months[l.month - 1]}';
  }

  /// Plan usage for each agent, read on the VM from the CLIs' own account commands.
  Widget _usageCard() {
    if (c.usage == null && !c.usageLoading && c.usageError == null) WidgetsBinding.instance.addPostFrameCallback((_) => c.loadUsage());
    final u = c.usage ?? const <AgentUsage>[];
    return SurfaceCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(child: Text('Plan usage', style: AppText.bodyStrong)),
              if (c.usageLoading)
                const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2, color: Palette.text))
              else
                RoundIconButton(icon: Icons.refresh_rounded, label: 'Refresh usage', onTap: () => c.loadUsage(fresh: true)),
            ],
          ),
          if (c.usageError != null) Text('Couldn\'t read usage: ${c.usageError}', style: AppText.label),
          if (c.gpt != null) ...[
            const SizedBox(height: 12),
            Text('GPT · Amazon Bedrock', style: AppText.cardLabel),
            Text('${bedrockCost(c.gpt!['month'])} estimated this month (UTC)', style: AppText.label),
            Text('Today: ${bedrockCost(c.gpt!['today'])}', style: AppText.label),
            if (c.gpt!['note'] != null) Text('${c.gpt!['note']}', style: AppText.caption),
          ],
          for (final a in u) ...[
            const SizedBox(height: 12),
            Text([a.name, ?a.plan].join(' · '), style: AppText.cardLabel),
            if (!a.ok) Text(a.error ?? 'Not available', style: AppText.label),
            for (final m in a.meters)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Expanded(flex: 3, child: Text(m.label, style: AppText.label.copyWith(color: Palette.text))),
                        const SizedBox(width: 8),
                        Flexible(
                          flex: 2,
                          child: Text(
                            m.usedPercent == null ? '—' : '${m.usedPercent!.toStringAsFixed(m.usedPercent! % 1 == 0 ? 0 : 1)}% used',
                            style: AppText.label,
                            textAlign: TextAlign.end,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 4),
                    ClipRRect(
                      borderRadius: BorderRadius.circular(3),
                      child: LinearProgressIndicator(
                        value: ((m.usedPercent ?? 0) / 100).clamp(0, 1).toDouble(),
                        minHeight: 6,
                        backgroundColor: Palette.surfacePressed,
                        color: (m.usedPercent ?? 0) >= 90 ? const Color(0xFFB4233C) : Palette.text,
                      ),
                    ),
                    if (m.detail != null || m.resetsAt != null)
                      Padding(
                        padding: const EdgeInsets.only(top: 2),
                        child: Text([if (a.agent == 'kiro' || a.agent == 'cursor') ?m.detail, if (m.resetsAt != null) 'resets ${_when(m.resetsAt!)}'].join(' · '), style: AppText.caption),
                      ),
                  ],
                ),
              ),
            if (a.note != null) Padding(padding: const EdgeInsets.only(top: 6), child: Text(a.note!, style: AppText.label)),
          ],
        ],
      ),
    );
  }

  Widget _resultsCard() => SurfaceCard(
    onTap: () => Navigator.of(context).push(MaterialPageRoute(builder: (_) => ResultsScreen(controller: c))),
    child: Row(
      children: [
        const Icon(Icons.inventory_2_outlined, color: Palette.text),
        const SizedBox(width: 12),
        Expanded(child: Text('Results', style: AppText.bodyStrong)),
        const Icon(Icons.chevron_right_rounded, color: Palette.secondary),
      ],
    ),
  );

  List<Widget> _history() => [
    const SizedBox(height: Space.section),
    Text('History', style: AppText.title),
    const SizedBox(height: 8),
    if (c.sessions.isEmpty) Text('No sessions yet.', style: AppText.label),
    for (final s in c.sessions)
      Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: SurfaceCard(
          onTap: () => _openSession(s),
          child: Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(s.title.isEmpty ? 'Untitled session' : s.title, style: AppText.bodyStrong, maxLines: 2, overflow: TextOverflow.ellipsis),
                    const SizedBox(height: 2),
                    Text(
                      [s.project, _agentLabel(s), ago(s.updatedAt ?? s.createdAt)].where((x) => x.isNotEmpty).join(' · '),
                      style: AppText.label,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              StatusChip(s.status),
            ],
          ),
        ),
      ),
  ];

  String _agentLabel(Session s) {
    final a = c.agents.where((a) => a.id == s.agent).firstOrNull;
    return a == null ? '${s.agent} ${s.model}'.trim() : '${a.name} ${a.modelName(s.model)}';
  }
}


/// Name, optional private GitHub repo, Create. Pops with a note for the snackbar.
class _NewProjectSheet extends StatefulWidget {
  const _NewProjectSheet({required this.controller});
  final CodingController controller;
  @override
  State<_NewProjectSheet> createState() => _NewProjectSheetState();
}

class _NewProjectSheetState extends State<_NewProjectSheet> {
  final _name = TextEditingController();
  bool _github = false;
  bool _busy = false;
  String? _error;
  static final _valid = RegExp(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$');

  @override
  void dispose() {
    _name.dispose();
    super.dispose();
  }

  Future<void> _create() async {
    final name = _name.text.trim();
    if (!_valid.hasMatch(name)) return setState(() => _error = 'Use letters, digits, dot, dash or underscore, starting with a letter or digit.');
    setState(() => (_busy = true, _error = null));
    try {
      final note = await widget.controller.createProject(name, github: _github);
      if (mounted) Navigator.of(context).pop(note ?? 'Created $name. It is selected for your new session.');
    } on CodingException catch (e) {
      if (mounted) setState(() => (_busy = false, _error = e.message));
    }
  }

  @override
  Widget build(BuildContext context) => Padding(
    padding: EdgeInsets.fromLTRB(Space.page, 0, Space.page, 16 + MediaQuery.of(context).viewInsets.bottom + MediaQuery.of(context).padding.bottom),
    child: Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text('New project', style: AppText.title),
        const SizedBox(height: 4),
        Text('An empty git project in ~/projects on the VM, with a README and a first commit.', style: AppText.label),
        const SizedBox(height: 12),
        TextField(
          controller: _name,
          autofocus: true,
          enabled: !_busy,
          style: AppText.body.copyWith(fontSize: 16),
          decoration: const InputDecoration(hintText: 'Project name, e.g. my-app'),
          onSubmitted: (_) => _create(),
        ),
        const SizedBox(height: 8),
        SwitchListTile(
          contentPadding: EdgeInsets.zero,
          title: Text('Also create a private GitHub repo', style: AppText.bodyStrong),
          subtitle: Text('On ichakaike-blip, set as origin and pushed', style: AppText.label),
          value: _github,
          activeTrackColor: Palette.text,
          onChanged: _busy ? null : (v) => setState(() => _github = v),
        ),
        if (_error != null) Padding(padding: const EdgeInsets.only(bottom: 8), child: Text(_error!, style: AppText.label.copyWith(color: const Color(0xFFB4233C)))),
        const SizedBox(height: 8),
        PillButton('Create project', onTap: _busy ? null : _create, busy: _busy, icon: Icons.add_rounded),
      ],
    ),
  );
}
