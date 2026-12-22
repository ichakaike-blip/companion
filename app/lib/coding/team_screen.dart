import 'dart:async';
import 'package:flutter/services.dart' show Clipboard, ClipboardData;
import 'dart:typed_data';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart' show ScrollDirection;
import 'package:file_picker/file_picker.dart';
import 'package:image_picker/image_picker.dart';
import '../ui/theme.dart';
import '../ui/rich_reply.dart';
import 'client.dart';
import 'controller.dart';
import 'models.dart';
import 'image_clipboard.dart';
import 'team_usage_panel.dart';
import 'voice_prompt.dart';

class TeamScreen extends StatefulWidget {
  const TeamScreen({super.key, required this.controller});
  final CodingController controller;
  @override
  State<TeamScreen> createState() => _TeamScreenState();
}

class _TeamScreenState extends State<TeamScreen> with WidgetsBindingObserver {
  CodingClient get client => widget.controller.client!;
  final prompt = TextEditingController(), scroll = ScrollController();
  final drafts = <String?, (String, List<OutgoingFile>)>{};
  final files = <OutgoingFile>[];
  final images = <String, Future<Uint8List>>{};
  List<Agent> agents = [];
  List<Map<String, dynamic>> runs = [], messages = [];
  Map<String, dynamic>? detail;
  final models = <String, String>{};
  String? project, selected, error;
  String mode = 'edits';
  int passes = 2;
  bool worktree = true, loading = true, sending = false, refreshing = false, dictating = false;
  Timer? timer;
  bool showJumpLatest = false;
  int bottomRequest = 0;
  String executor = 'kiro';
  bool get ready => ['antigravity', executor, 'codex'].every(
    (id) => agents.any((a) => a.id == id && a.available && a.models.isNotEmpty),
  );
  bool get active => [
    'working',
    'reviewing',
    'fixing',
  ].contains((detail?['run'] as Map?)?['status']);
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    scroll.addListener(_updateJumpLatest);
    project = widget.controller.projectId;
    _load();
    _poll();
  }

  void _poll() {
    timer ??= Timer.periodic(const Duration(seconds: 1), (_) {
      if (ModalRoute.of(context)?.isCurrent ?? false) _refresh();
    });
  }

  @override
  void dispose() {
    timer?.cancel();
    prompt.dispose();
    scroll.removeListener(_updateJumpLatest);
    scroll.dispose();
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _poll();
      _refresh();
    } else {
      timer?.cancel();
      timer = null;
    }
  }

  void _error(String message) {
    if (mounted) setState(() => error = message);
  }

  Future<void> _load() async {
    try {
      final config = await client.teamConfig();
      if (!mounted) return;
      setState(() {
        agents = (config['agents'] as List? ?? [])
            .whereType<Map>()
            .map((x) => Agent.fromJson(x.cast<String, dynamic>()))
            .toList();
        for (final a in agents) {
          if (!a.models.any((m) => m.id == models[a.id])) {
            models[a.id] = a.defaultModel;
          }
        }
        loading = false;
      });
    } on CodingException catch (e) {
      _error(e.message);
      if (mounted) setState(() => loading = false);
    }
    await _refresh();
  }

  Future<void> _refresh() async {
    if (refreshing || !mounted) return;
    refreshing = true;
    try {
      final list = await client.teamRuns();
      final id = selected;
      final data = id == null ? null : await client.teamRun(id);
      final chat = id == null ? null : await client.teamChat(id);
      if (!mounted || id != selected) return;
      final follow =
          !scroll.hasClients ||
          scroll.position.maxScrollExtent - scroll.offset < 140;
      setState(() {
        runs = list;
        detail = data;
        messages = (chat?['messages'] as List? ?? [])
            .whereType<Map>()
            .map((x) => x.cast<String, dynamic>())
            .toList();
      });
      if (follow) _bottom();
      _measureJumpLatest();
    } on CodingException catch (e) {
      _error(e.message);
    } finally {
      refreshing = false;
    }
  }

  void _updateJumpLatest() {
    if (!mounted) return;
    final visible =
        messages.isNotEmpty &&
        scroll.hasClients &&
        scroll.position.maxScrollExtent - scroll.offset > 140;
    if (visible != showJumpLatest) setState(() => showJumpLatest = visible);
  }

  void _measureJumpLatest() {
    WidgetsBinding.instance.addPostFrameCallback((_) => _updateJumpLatest());
  }

  void _bottom({bool animate = false}) {
    unawaited(_finishBottom(++bottomRequest, animate));
  }

  Future<void> _finishBottom(int request, bool animate) async {
    // Variable-height rows refine their scroll extent as the tail is laid out.
    // Recheck after layout rather than stopping at the first estimated extent.
    for (var attempt = 0; attempt < 6; attempt++) {
      await WidgetsBinding.instance.endOfFrame;
      if (!mounted || request != bottomRequest || !scroll.hasClients) return;
      final target = scroll.position.maxScrollExtent;
      if (attempt > 0 && (target - scroll.offset).abs() < 1) break;
      if (attempt == 0 && animate && !Motion.reduced(context)) {
        await scroll.animateTo(
          target,
          duration: const Duration(milliseconds: 240),
          curve: Motion.easeOut,
        );
      } else {
        scroll.jumpTo(target);
      }
    }
    _updateJumpLatest();
  }

  void _select(String? id) {
    if (sending || id == selected) return;
    drafts[selected] = (prompt.text, List.of(files));
    final draft = drafts.remove(id);
    prompt.text = draft?.$1 ?? '';
    files
      ..clear()
      ..addAll(draft?.$2 ?? []);
    setState(() {
      selected = id;
      if (id == null) {
        mode = 'edits';
        worktree = true;
      }
      bottomRequest++;
      showJumpLatest = false;
      detail = null;
      messages = [];
      images.clear();
      error = null;
      dictating = false;
    });
    _refresh();
  }

  void _addFile(OutgoingFile f) {
    if (!mounted) return;
    if (files.length >= 6) return _error('Up to 6 files per message.');
    if (f.bytes.length > 10 * 1024 * 1024) {
      return _error('Each file must be under 10 MB.');
    }
    if (files.fold<int>(0, (n, f) => n + f.bytes.length) + f.bytes.length >
        20 * 1024 * 1024) {
      return _error('Attachments must total under 20 MB.');
    }
    setState(() => files.add(f));
  }

  Future<void> _photo(ImageSource source) async {
    try {
      final f = await ImagePicker().pickImage(
        source: source,
        maxWidth: 2400,
        maxHeight: 2400,
        imageQuality: 85,
      );
      if (f != null) {
        _addFile(
          OutgoingFile(
            f.name,
            f.mimeType ??
                (f.name.toLowerCase().endsWith('.png')
                    ? 'image/png'
                    : 'image/jpeg'),
            await f.readAsBytes(),
          ),
        );
      }
    } catch (_) {
      _error('Could not open Photos or Camera.');
    }
  }

  Future<void> _file() async {
    try {
      for (final f in await FilePicker.pickFiles(
        type: FileType.custom,
        allowedExtensions: const [
          'png',
          'jpg',
          'jpeg',
          'webp',
          'gif',
          'pdf',
          'mp3',
          'mp4',
          'txt',
          'md',
          'json',
          'csv',
          'yaml',
          'yml',
        ],
      )) {
        final ext = f.name.split('.').last.toLowerCase();
        final mime = switch (ext) {
          'png' => 'image/png',
          'jpg' || 'jpeg' => 'image/jpeg',
          'webp' => 'image/webp',
          'gif' => 'image/gif',
          'pdf' => 'application/pdf',
          'mp3' => 'audio/mpeg',
          'mp4' => 'video/mp4',
          _ => 'text/plain',
        };
        _addFile(OutgoingFile(f.name, mime, await f.xFile.readAsBytes()));
      }
    } catch (_) {
      _error('Could not open that file.');
    }
  }

  void _attach() {
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      isScrollControlled: true,
      builder: (ctx) => SafeArea(
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              ListTile(
                leading: const Icon(Icons.photo_library_outlined),
                title: const Text('Photo or screenshot'),
                onTap: () {
                  Navigator.pop(ctx);
                  _photo(ImageSource.gallery);
                },
              ),
              ListTile(
                leading: const Icon(Icons.camera_alt_outlined),
                title: const Text('Camera'),
                onTap: () {
                  Navigator.pop(ctx);
                  _photo(ImageSource.camera);
                },
              ),
              ListTile(
                leading: const Icon(Icons.attach_file),
                title: const Text('File'),
                onTap: () {
                  Navigator.pop(ctx);
                  _file();
                },
              ),
              ListTile(
                leading: const Icon(Icons.content_paste),
                title: const Text('Paste image'),
                onTap: () {
                  Navigator.pop(ctx);
                  ImageClipboard.paste(onImage: _addFile, onError: _error);
                },
              ),
            ],
          ),
        ),
      ),
    );
  }

  void _voiceComplete(String draft, String? message) {
    if (!mounted) return;
    setState(() => dictating = false);
    if (message != null) _error(message);
    if (draft.trim().isEmpty) return;
    final prefix = prompt.text.isEmpty ? '' : '${prompt.text}\n';
    final text = prefix + draft.trim();
    prompt.value = TextEditingValue(
      text: text,
      selection: TextSelection.collapsed(offset: text.length),
    );
  }

  Future<void> _send() async {
    if (sending ||
        (prompt.text.trim().isEmpty && files.isEmpty) ||
        (selected == null && (!ready || project == null))) {
      return;
    }
    final text = prompt.text, attached = List.of(files);
    setState(() {
      sending = true;
      error = null;
    });
    try {
      if (selected != null) {
        await client.messageTeam(selected!, text, files: attached);
      } else {
        final r = await client.createTeam({
          'project': project,
          'prompt': text,
          'chat': true,
          'agy_model': models['antigravity'],
          'executor': executor,
          '${executor}_model': models[executor],
          'codex_model': models['codex'],
          'mode': mode,
          'max_passes': passes,
          'worktree': worktree,
          if (attached.isNotEmpty)
            'attachments': [for (final f in attached) f.toJson()],
        });
        if (!mounted) return;
        selected = r['id'] as String;
      }
      if (!mounted) return;
      if (prompt.text == text) prompt.clear();
      setState(() => files.removeWhere(attached.contains));
      await _refresh();
      _bottom();
    } on CodingException catch (e) {
      _error(e.message);
    } finally {
      if (mounted) setState(() => sending = false);
    }
  }

  void _history() {
    String query = '';
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      isScrollControlled: true,
      useSafeArea: true,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, update) {
          final matches = runs.where(
            (r) =>
                "${r['title']} ${r['project']}".toLowerCase().contains(query),
          );
          return Padding(
            padding: EdgeInsets.only(
              bottom: MediaQuery.viewInsetsOf(ctx).bottom,
            ),
            child: SizedBox(
              height: MediaQuery.sizeOf(ctx).height * .68,
              child: Column(
                children: [
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 16),
                    child: TextField(
                      decoration: const InputDecoration(
                        prefixIcon: Icon(Icons.search),
                        hintText: 'Find a chat or project',
                      ),
                      onChanged: (value) =>
                          update(() => query = value.trim().toLowerCase()),
                    ),
                  ),
                  Expanded(
                    child: ListView(
                      children: [
                        if (matches.isEmpty)
                          const ListTile(
                            title: Text('No matching conversations'),
                          ),
                        for (final r in matches)
                          ListTile(
                            selected: r['id'] == selected,
                            title: Text(
                              '${r['title']}',
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                            ),
                            subtitle: Text("${r['project']} · ${r['status']}"),
                            onTap: () {
                              Navigator.pop(ctx);
                              _select(r['id'] as String);
                            },
                          ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          );
        },
      ),
    );
  }

  Widget _selectField<T>(
    String label,
    T? value,
    List<DropdownMenuItem<T>> items,
    void Function(T?) change,
  ) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 8),
    child: DropdownButtonFormField<T>(
      key: ValueKey('$label:$value'),
      initialValue: items.any((i) => i.value == value) ? value : null,
      isExpanded: true,
      decoration: InputDecoration(labelText: label),
      items: items,
      onChanged: change,
    ),
  );
  Future<void> _teamControl(bool resume, {String? lead}) async {
    final id = selected;
    if (id == null) return;
    try {
      if (lead != null) {
        await client.handoffTeam(id, lead);
      } else if (resume) {
        await client.teamAction(id, resume: true);
      } else {
        await client.reviewTeam(id);
      }
      await _refresh();
    } on CodingException catch (e) {
      _error(e.message);
    }
  }

  void _settings() {
    final id = selected;
    final run = detail?['run'] as Map?;
    if (id != null && run == null) return;
    final fields = {
      'antigravity': 'agy_model',
      'kiro': 'kiro_model',
      'cursor': 'cursor_model',
      'codex': 'codex_model',
    };
    final choices = id == null
        ? models
        : {
            for (final a in agents)
              a.id: (run?[fields[a.id]] ?? models[a.id]).toString(),
          };
    var worker = id == null
        ? executor
        : (run?['executor'] as String? ?? 'kiro');
    var permission = run?['mode'] as String? ?? mode;
    var limit = (run?['max_passes'] as int? ?? passes).clamp(1, 5).toInt();
    var saving = false;
    String? warning;

    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, update) => SafeArea(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(20),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  id == null ? 'New chat settings' : 'Conversation settings',
                  style: const TextStyle(
                    fontSize: 22,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                _selectField<String>(
                  'Executor',
                  worker,
                  [
                    for (final a in agents.where(
                      (a) => a.id == 'kiro' || a.id == 'cursor',
                    ))
                      DropdownMenuItem(
                        value: a.id,
                        enabled: a.available && a.models.isNotEmpty,
                        child: Text(
                          a.available ? a.name : '${a.name} (unavailable)',
                        ),
                      ),
                  ],
                  (value) {
                    if (value == null) return;
                    update(() {
                      worker = value;
                      final agent = agents.firstWhere((a) => a.id == value);
                      if (!agent.models.any((m) => m.id == choices[value]))
                        choices[value] = agent.defaultModel;
                    });
                    if (id == null) setState(() => executor = value);
                  },
                ),
                for (final a in agents.where(
                  (a) =>
                      a.id == 'antigravity' ||
                      a.id == 'codex' ||
                      a.id == worker,
                ))
                  _selectField<String>(
                    a.id == 'antigravity'
                        ? 'AGY'
                        : a.id == 'kiro'
                        ? 'Kiro model'
                        : a.id == 'cursor'
                        ? 'Cursor model'
                        : 'Codex · Bedrock',
                    choices[a.id],
                    [
                      for (final m in a.models)
                        DropdownMenuItem(
                          value: m.id,
                          child: Text(m.name, overflow: TextOverflow.ellipsis),
                        ),
                    ],
                    (v) {
                      setState(() => choices[a.id] = v!);
                      update(() {});
                    },
                  ),
                _selectField<String>(
                  'Permissions',
                  permission,
                  const [
                    DropdownMenuItem(
                      value: 'edits',
                      child: Text('Allow edits · commands ask'),
                    ),
                    DropdownMenuItem(value: 'ask', child: Text('Ask first')),
                    DropdownMenuItem(
                      value: 'auto',
                      child: Text('Approve for me · full trust'),
                    ),
                  ],
                  (v) {
                    permission = v!;
                    if (id == null) mode = permission;
                    update(() {});
                  },
                ),
                if (permission == 'auto')
                  const Text(
                    'Full trust allows every action, including deployment.',
                  ),
                _selectField<int>(
                  'Review passes',
                  limit,
                  [
                    for (var i = 1; i <= 5; i++)
                      DropdownMenuItem(value: i, child: Text('$i')),
                  ],
                  (v) {
                    limit = v!;
                    if (id == null) passes = limit;
                    update(() {});
                  },
                ),
                if (id == null)
                  CheckboxListTile(
                    contentPadding: EdgeInsets.zero,
                    title: const Text('Separate worktree'),
                    subtitle: const Text('Starts from committed HEAD'),
                    value: worktree,
                    onChanged: (v) {
                      setState(() => worktree = v!);
                      update(() {});
                    },
                  ),
                const Text(
                  'One round includes implementation and review. A pass ends the task early. Resume adds a round if needed.',
                ),
                if (id != null) ...[
                  const Text(
                    'Permissions apply from the next action. Full trust can approve pending requests. Models change on the next job. This checkout stays fixed.',
                  ),
                  if (warning != null)
                    Text(warning!, style: const TextStyle(color: Colors.red)),
                  FilledButton(
                    onPressed: saving
                        ? null
                        : () async {
                            update(() => saving = true);
                            try {
                              await client.configureTeam(id, {
                                if (permission != run?['mode'])
                                  'mode': permission,
                                if (limit !=
                                    (run?['max_passes'] as int? ?? 2).clamp(
                                      1,
                                      5,
                                    ))
                                  'max_passes': limit,
                                if (worker != (run?['executor'] ?? 'kiro'))
                                  'executor': worker,
                                for (final entry in choices.entries.where(
                                  (e) =>
                                      e.key == 'antigravity' ||
                                      e.key == 'codex' ||
                                      e.key == worker,
                                ))
                                  if (entry.value != run?[fields[entry.key]])
                                    fields[entry.key]!: entry.value,
                              });
                              if (ctx.mounted) Navigator.pop(ctx);
                              await _refresh();
                            } on CodingException catch (e) {
                              if (ctx.mounted) {
                                update(() {
                                  saving = false;
                                  warning = e.message;
                                });
                              }
                            }
                          },
                    child: Text(saving ? 'Saving…' : 'Apply to this chat'),
                  ),
                ],
                TextButton(
                  onPressed: () {
                    Navigator.pop(ctx);
                    _load();
                  },
                  child: const Text('Refresh team accounts'),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _message(Map<String, dynamic> m) {
    final user = m['role'] == 'user', system = m['role'] == 'system';
    return Align(
      alignment: user ? Alignment.centerRight : Alignment.centerLeft,
      child: Container(
        key: ValueKey(m['id']),
        constraints: const BoxConstraints(maxWidth: 680),
        margin: const EdgeInsets.symmetric(vertical: 7),
        padding: user || system
            ? const EdgeInsets.all(14)
            : const EdgeInsets.symmetric(vertical: 10),
        decoration: BoxDecoration(
          color: user
              ? const Color(0xffe8f2ee)
              : system
              ? Palette.surface
              : Colors.transparent,
          borderRadius: BorderRadius.circular(18),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (!user && !system)
              Row(
                children: [
                  Text(
                    m['role'] == 'codex' ? 'Codex' : 'AGY',
                    style: const TextStyle(
                      fontWeight: FontWeight.w700,
                      color: Color(0xff146957),
                    ),
                  ),
                  const Spacer(),
                  IconButton(
                    tooltip: 'Copy reply',
                    icon: const Icon(Icons.copy_outlined, size: 17),
                    onPressed: () => Clipboard.setData(
                      ClipboardData(text: m['text']?.toString() ?? ''),
                    ),
                  ),
                ],
              ),
            if (!user && !system)
              RichReply(
                '${m['text'] ?? ''}',
                style: const TextStyle(fontSize: 16, height: 1.6),
              )
            else
              SelectableText(
                '${m['text'] ?? ''}',
                style: TextStyle(fontSize: system ? 12 : 15, height: 1.5),
              ),
            for (final a in (m['attachments'] as List? ?? []).whereType<Map>())
              if (a['kind'] == 'image')
                FutureBuilder<Uint8List>(
                  future: images.putIfAbsent(
                    '$selected:${a['path']}',
                    () => client.teamImage(selected!, a['path'] as String),
                  ),
                  builder: (ctx, snapshot) => snapshot.hasData
                      ? Padding(
                          padding: const EdgeInsets.only(top: 8),
                          child: Image.memory(
                            snapshot.data!,
                            height: 220,
                            cacheWidth: 1080,
                            fit: BoxFit.contain,
                            errorBuilder: (_, e, stack) => Text('${a['name']}'),
                          ),
                        )
                      : Text('${a['name']}'),
                )
              else
                Text('${a['name']}'),
            if (user)
              const Padding(
                padding: EdgeInsets.only(top: 6),
                child: Text(
                  'Sent',
                  style: TextStyle(fontSize: 10, color: Palette.secondary),
                ),
              ),
          ],
        ),
      ),
    );
  }

  bool memberBusy(Map s) => (s['jobs'] as List? ?? []).whereType<Map>().any(
    (j) => ['running', 'queued'].contains(j['status']),
  );
  String progressText() {
    final prefix = messages.isNotEmpty && messages.last['role'] == 'user'
        ? 'Message sent · '
        : '';
    final updates = (detail?['members'] as List? ?? [])
        .whereType<Map>()
        .where(memberBusy)
        .where((s) => s['activity'] is Map)
        .toList();
    updates.sort(
      (a, b) => '${(b['activity'] as Map)['ts']}'.compareTo(
        '${(a['activity'] as Map)['ts']}',
      ),
    );
    if (updates.isEmpty) {
      final wait = '${(detail?['run'] as Map?)?['detail'] ?? ''}';
      if (wait.contains('waiting') || wait.contains('queued')) return '$prefix$wait';
      return '${prefix}Agent is working · waiting for the next update';
    }
    final s = updates.first,
        event = s['activity'] as Map,
        data = event['data'] as Map? ?? {};
    final time = DateTime.tryParse('${event['ts']}');
    final age = time == null ? 0 : DateTime.now().difference(time).inSeconds;
    return '$prefix${s['agent'] == 'antigravity' ? 'AGY' : s['agent']}: ${data['title'] ?? 'Preparing a reply'} · updated ${age < 0 ? 0 : age}s ago';
  }

  void _showActivity() {
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      useSafeArea: true,
      builder: (ctx) =>
          SafeArea(child: SingleChildScrollView(child: _activity())),
    );
  }

  Widget _activity() {
    final members =
        (detail?['members'] as List? ?? []).whereType<Map>().toList()
          ..sort((a, b) => (memberBusy(b) ? 1 : 0) - (memberBusy(a) ? 1 : 0));
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const Padding(
          padding: EdgeInsets.symmetric(horizontal: 16),
          child: Text(
            'Team activity',
            style: TextStyle(fontSize: 20, fontWeight: FontWeight.w600),
          ),
        ),
        Padding(
          padding: const EdgeInsets.all(16),
          child: SelectableText("${(detail?['run'] as Map?)?['cwd'] ?? ''}"),
        ),
        if (members.isEmpty)
          const ListTile(title: Text('No agent activity yet')),
        for (final s in members)
          ListTile(
            title: Text(
              "${{'antigravity': 'AGY · Lead', 'kiro': 'Kiro · Worker', 'cursor': 'Cursor · Worker', 'codex': s['role'] == 'working' ? 'Codex · Lead' : 'Codex · Review'}[s['agent']]} · ${s['model']}",
              style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600),
            ),
            trailing: const Icon(Icons.chevron_right),
            subtitle: Text(
              '${((s['activity'] as Map?)?['data'] as Map?)?['title'] ?? ((s['jobs'] as List? ?? []).isEmpty ? 'idle' : (s['jobs'] as List).last['status'])}',
            ),
            onTap: () => Navigator.of(context).push(
              MaterialPageRoute(
                builder: (_) =>
                    _TeamTranscript(client: client, id: s['id'] as String),
              ),
            ),
          ),
      ],
    );
  }

  Widget _approval(Approval a) => Container(
    margin: const EdgeInsets.symmetric(vertical: 8),
    padding: const EdgeInsets.all(14),
    decoration: BoxDecoration(
      color: Palette.accent,
      borderRadius: BorderRadius.circular(16),
    ),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(a.title),
        Text(a.detail),
        Wrap(
          children: [
            for (final choice in [ApprovalDecision.once, ApprovalDecision.deny])
              TextButton(
                onPressed: () async {
                  try {
                    await client.decide(a.id, choice, sessionId: a.sessionId);
                    await _refresh();
                  } on CodingException catch (e) {
                    _error(e.message);
                  }
                },
                child: Text(
                  choice == ApprovalDecision.once ? 'Approve once' : 'Deny',
                ),
              ),
          ],
        ),
      ],
    ),
  );
  @override
  Widget build(BuildContext context) {
    final pending = [
      for (final s in (detail?['members'] as List? ?? []).whereType<Map>())
        for (final a in (s['approvals'] as List? ?? []).whereType<Map>())
          Approval.fromJson(a.cast<String, dynamic>()),
    ];
    final run = detail?['run'] as Map?;
    final direct = run?['lead'] == 'codex';
    final name = direct ? 'Codex' : 'AGY';
    final status = (detail?['run'] as Map?)?['status'];
    return Scaffold(
      backgroundColor: Palette.page,
      appBar: AppBar(
        titleSpacing: 0,
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              run?['title']?.toString() ?? 'Team',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w600),
            ),
            if (run != null)
              Text(
                "${run['project']} · ${run['branch'] == null ? 'Project' : 'Worktree'}",
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 12, color: Palette.secondary),
              ),
          ],
        ),
        backgroundColor: Palette.page,
        actions: [
          IconButton(
            tooltip: 'Conversations',
            onPressed: sending ? null : _history,
            icon: const Icon(Icons.chat_bubble_outline),
          ),
          IconButton(
            tooltip: 'New chat',
            onPressed: sending ? null : () => _select(null),
            icon: const Icon(Icons.add),
          ),
          IconButton(
            tooltip: 'Chat settings',
            onPressed: _settings,
            icon: const Icon(Icons.tune),
          ),
        ],
      ),
      body: SafeArea(
        child: Column(
          children: [
            if (loading) const LinearProgressIndicator(),
            if (selected == null)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 20),
                child: Row(
                  children: [
                    Expanded(
                      child: DropdownButton<String>(
                        value:
                            widget.controller.projects.any(
                              (p) => p.id == project,
                            )
                            ? project
                            : null,
                        isExpanded: true,
                        hint: const Text('Project'),
                        items: [
                          for (final p in widget.controller.projects.where(
                            (p) => !p.external,
                          ))
                            DropdownMenuItem(value: p.id, child: Text(p.name)),
                        ],
                        onChanged: sending
                            ? null
                            : (v) => setState(() => project = v),
                      ),
                    ),
                  ],
                ),
              ),
            if (error != null)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 20),
                child: Text(error!, style: const TextStyle(color: Colors.red)),
              ),
            if (['needs_attention', 'interrupted'].contains(status))
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 20),
                child: Text(
                  '${(detail?['run'] as Map?)?['detail'] ?? 'Send a message to continue'}',
                  style: const TextStyle(
                    fontSize: 12,
                    color: Palette.secondary,
                  ),
                ),
              ),
            if (!loading && !ready && selected == null)
              TextButton(
                onPressed: _settings,
                child: const Text('Check team accounts in settings'),
              ),
            Expanded(
              child: Stack(
                children: [
                  NotificationListener<ScrollMetricsNotification>(
                    onNotification: (_) {
                      _measureJumpLatest();
                      return false;
                    },
                    child: NotificationListener<UserScrollNotification>(
                      onNotification: (notification) {
                        if (notification.direction != ScrollDirection.idle) {
                          bottomRequest++;
                        }
                        return false;
                      },
                      child: ListView(
                        controller: scroll,
                        padding: const EdgeInsets.symmetric(horizontal: 16),
                        children: [
                          if (messages.isEmpty)
                            const Padding(
                              padding: EdgeInsets.symmetric(
                                vertical: 60,
                                horizontal: 14,
                              ),
                              child: Column(
                                children: [
                                  Icon(
                                    Icons.groups_outlined,
                                    size: 42,
                                    color: Color(0xff146957),
                                  ),
                                  SizedBox(height: 16),
                                  Text(
                                    'What shall we build?',
                                    style: TextStyle(
                                      fontSize: 30,
                                      letterSpacing: -1,
                                      fontWeight: FontWeight.w500,
                                    ),
                                  ),
                                  SizedBox(height: 10),
                                  Text(
                                    'AGY coordinates, Kiro or Cursor builds and Codex reviews.',
                                    textAlign: TextAlign.center,
                                    style: TextStyle(color: Palette.secondary),
                                  ),
                                ],
                              ),
                            ),
                          for (final m in messages) _message(m),
                          for (final a in pending) _approval(a),
                        ],
                      ),
                    ),
                  ),
                  if (showJumpLatest)
                    Positioned(
                      left: 0,
                      right: 0,
                      bottom: 12,
                      child: Center(
                        child: FloatingActionButton.small(
                          heroTag: null,
                          tooltip: 'Jump to latest message',
                          backgroundColor: Palette.page,
                          foregroundColor: Palette.text,
                          shape: const CircleBorder(
                            side: BorderSide(
                              color: Palette.tertiary,
                              width: .5,
                            ),
                          ),
                          elevation: 2,
                          onPressed: () => _bottom(animate: true),
                          child: const Icon(Icons.arrow_downward, size: 20),
                        ),
                      ),
                    ),
                ],
              ),
            ),
            if (pending.isNotEmpty)
              TextButton.icon(
                onPressed: () => _bottom(animate: true),
                icon: const Icon(Icons.pending_actions),
                label: Text('Review pending requests (${pending.length})'),
              ),
            const Divider(height: 1, color: Color(0xffe2e8e5)),
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: Row(
                children: [
                  if (!active && run?['lead'] != null)
                    TextButton(
                      onPressed: () => _teamControl(
                        false,
                        lead: direct ? 'antigravity' : 'codex',
                      ),
                      child: Text(
                        direct ? 'Continue with AGY' : 'Continue with Codex',
                      ),
                    ),
                  if (active)
                    TextButton(
                      onPressed: () async {
                        try {
                          await client.teamAction(selected!, resume: false);
                          await _refresh();
                        } on CodingException catch (e) {
                          _error(e.message);
                        }
                      },
                      child: const Text('Stop'),
                    ),
                  if (detail != null)
                    TextButton(
                      onPressed: _showActivity,
                      child: const Text('Activity'),
                    ),
                  TextButton.icon(
                    icon: const Icon(Icons.query_stats, size: 17),
                    label: const Text('Usage'),
                    onPressed: () => showModalBottomSheet<void>(
                      context: context,
                      showDragHandle: true,
                      builder: (_) => SafeArea(
                        child: SingleChildScrollView(
                          padding: const EdgeInsets.symmetric(horizontal: 20),
                          child: TeamUsagePanel(
                            client: client,
                            teamId: selected,
                          ),
                        ),
                      ),
                    ),
                  ),
                  if (detail != null)
                    TextButton(
                      onPressed: _settings,
                      child: Text(
                        "${{'edits': 'Allow edits', 'ask': 'Ask first', 'auto': 'Full trust'}[run?['mode']] ?? 'Settings'} · ${(detail!['run'] as Map)['pass'] ?? 1}/${(detail!['run'] as Map)['max_passes'] ?? 2}",
                      ),
                    ),
                  if ([
                    'needs_attention',
                    'cancelled',
                    'interrupted',
                  ].contains(status))
                    TextButton(
                      onPressed: () => _teamControl(true),
                      child: const Text('Resume'),
                    ),
                  if (!active && detail != null)
                    TextButton(
                      onPressed: () => _teamControl(false),
                      child: const Text('Request review'),
                    ),
                ],
              ),
            ),
            if (active)
              Padding(
                padding: const EdgeInsets.only(top: 6),
                child: Text(
                  progressText(),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    fontSize: 13,
                    color: Palette.secondary,
                  ),
                ),
              ),
            Container(
              margin: const EdgeInsets.fromLTRB(16, 8, 16, 12),
              padding: const EdgeInsets.all(8),
              decoration: BoxDecoration(
                color: Palette.page,
                border: Border.all(color: Palette.tertiary),
                borderRadius: BorderRadius.circular(24),
              ),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  if (files.isNotEmpty)
                    SizedBox(
                      height: 88,
                      child: ListView(
                        scrollDirection: Axis.horizontal,
                        children: [
                          for (final f in files)
                            Stack(
                              children: [
                                Padding(
                                  padding: const EdgeInsets.only(right: 12),
                                  child: Column(
                                    children: [
                                      if (f.isImage)
                                        Image.memory(
                                          Uint8List.fromList(f.bytes),
                                          height: 54,
                                          width: 74,
                                          fit: BoxFit.cover,
                                          errorBuilder: (_, e, s) =>
                                              const Icon(Icons.image),
                                        )
                                      else
                                        const Icon(Icons.attach_file, size: 54),
                                      SizedBox(
                                        width: 80,
                                        child: Text(
                                          f.name,
                                          maxLines: 1,
                                          overflow: TextOverflow.ellipsis,
                                          style: const TextStyle(fontSize: 10),
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                                Positioned(
                                  right: 0,
                                  top: 0,
                                  child: IconButton(
                                    tooltip: 'Remove ${f.name}',
                                    onPressed: () =>
                                        setState(() => files.remove(f)),
                                    icon: const Icon(Icons.close, size: 16),
                                  ),
                                ),
                              ],
                            ),
                        ],
                      ),
                    ),
                  if (dictating)
                    VoicePrompt((body) => client.teamVoice(selected, body), onComplete: _voiceComplete)
                  else
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.end,
                    children: [
                      IconButton(
                        tooltip: 'Attach images or files',
                        onPressed: _attach,
                        icon: const Icon(Icons.add),
                      ),
                      Expanded(
                        child: TextField(
                          controller: prompt,
                          minLines: 1,
                          maxLines: 5,
                          onChanged: (_) => setState(() {}),
                          contentInsertionConfiguration:
                              ImageClipboard.insertion(
                                onImage: _addFile,
                                onError: _error,
                              ),
                          contextMenuBuilder: (ctx, state) =>
                              ImageClipboard.menu(
                                ctx,
                                state,
                                onImage: _addFile,
                                onError: _error,
                              ),
                          decoration: InputDecoration(
                            hintText: active
                                ? 'Steer $name…'
                                : 'Message $name…',
                            filled: false,
                            border: InputBorder.none,
                            enabledBorder: InputBorder.none,
                            focusedBorder: InputBorder.none,
                          ),
                        ),
                      ),
                      IconButton(
                        tooltip: 'Dictate message',
                        onPressed: () => setState(() => dictating = true),
                        icon: const Icon(Icons.mic_none_rounded),
                      ),
                      IconButton(
                        tooltip: 'Send message',
                        style: IconButton.styleFrom(
                          backgroundColor: Palette.text,
                          foregroundColor: Palette.page,
                          disabledBackgroundColor: Palette.surface,
                        ),
                        onPressed:
                            !sending &&
                                (selected != null ||
                                    (ready && project != null)) &&
                                (prompt.text.trim().isNotEmpty ||
                                    files.isNotEmpty)
                            ? _send
                            : null,
                        icon: sending
                            ? const SizedBox(
                                width: 20,
                                height: 20,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              )
                            : const Icon(Icons.arrow_upward),
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _TeamTranscript extends StatefulWidget {
  const _TeamTranscript({required this.client, required this.id});
  final CodingClient client;
  final String id;
  @override
  State<_TeamTranscript> createState() => _TeamTranscriptState();
}

class _TeamTranscriptState extends State<_TeamTranscript> {
  String text = 'Loading…';
  @override
  void initState() {
    super.initState();
    _load();
  }

  bool showingDiff = false;
  Future<void> _load({bool changes = false}) async {
    try {
      String result;
      if (changes) {
        final d = await widget.client.diff(widget.id);
        result =
            'Branch: ${d.branch}\n\n${d.files.map((f) => f.path).join('\n')}\n\n${d.diff}';
      } else {
        final s = await widget.client.session(widget.id);
        result = buildTranscript(s.events)
            .where(
              (e) => [
                ItemKind.assistant,
                ItemKind.result,
                ItemKind.error,
                ItemKind.tool,
              ].contains(e.kind),
            )
            .map(
              (e) => e.kind == ItemKind.tool
                  ? '**${e.status ?? 'Action'}** · ${e.text}'
                  : e.text,
            )
            .join('\n\n');
      }
      if (mounted) {
        setState(() {
          text = result;
          showingDiff = changes;
        });
      }
    } on CodingException catch (e) {
      if (mounted) setState(() => text = e.message);
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(
      title: const Text('Team session'),
      actions: [
        IconButton(
          tooltip: 'Refresh transcript',
          onPressed: () => _load(),
          icon: const Icon(Icons.refresh),
        ),
        IconButton(
          tooltip: 'Changes',
          onPressed: () => _load(changes: true),
          icon: const Icon(Icons.difference_outlined),
        ),
      ],
    ),
    body: SingleChildScrollView(
      padding: const EdgeInsets.all(20),
      child: showingDiff
          ? SelectableText(
              text,
              style: const TextStyle(fontFamily: "monospace"),
            )
          : RichReply(text, style: AppText.body),
    ),
  );
}
