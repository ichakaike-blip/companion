import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:image_picker/image_picker.dart';

import '../ui/pressable.dart';
import '../ui/rich_reply.dart';
import '../ui/theme.dart';
import '../ui/widgets.dart';
import 'coding_widgets.dart';
import 'controller.dart';
import 'models.dart';
import 'image_clipboard.dart';
import 'team_usage_panel.dart';
import 'voice_prompt.dart';

enum _Pane { chat, changes, terminal }

/// One session: streamed transcript, approvals, prompt/cancel, diff and terminal.
class SessionScreen extends StatefulWidget {
  const SessionScreen({super.key, required this.state, required this.controller});
  final SessionState state;
  final CodingController controller;
  @override
  State<SessionScreen> createState() => _SessionScreenState();
}

class _SessionScreenState extends State<SessionScreen> {
  SessionState get s => widget.state;
  _Pane _pane = _Pane.chat;
  final _prompt = TextEditingController();
  final _command = TextEditingController();
  final _scroll = ScrollController();
  bool _showScrollBottom = false;
  bool _emulator = false;
  final _files = <OutgoingFile>[];
  static const _maxFileBytes = 10 * 1024 * 1024;
  int _itemCount = 0;
  int _textLength = 0;

  @override
  void initState() {
    super.initState();
    s.addListener(_followTail);
    _scroll.addListener(_onScroll);
  }

  @override
  void dispose() {
    s.removeListener(_followTail);
    _scroll.removeListener(_onScroll);
    _prompt.dispose();
    _command.dispose();
    _scroll.dispose();
    super.dispose();
  }

  void _onScroll() {
    if (!_scroll.hasClients) return;
    final show = _scroll.position.maxScrollExtent > 40 && _scroll.position.extentAfter > 140;
    if (show != _showScrollBottom) {
      setState(() => _showScrollBottom = show);
    }
  }

  void _scrollToBottom() {
    HapticFeedback.lightImpact();
    if (_scroll.hasClients) {
      _scroll.animateTo(
        _scroll.position.maxScrollExtent,
        duration: const Duration(milliseconds: 250),
        curve: Motion.easeOut,
      );
    }
  }

  /// Keeps the newest text in view while it streams, unless the user scrolled up to read.
  void _followTail() {
    final len = s.items.fold<int>(0, (n, i) => n + i.text.length);
    if (s.items.length == _itemCount && len == _textLength) return;
    final atBottom = !_scroll.hasClients || _scroll.position.extentAfter < 160;
    _itemCount = s.items.length;
    _textLength = len;
    if (!atBottom) {
      _onScroll();
      return;
    }
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (_scroll.hasClients) {
        _scroll.jumpTo(_scroll.position.maxScrollExtent);
        _onScroll();
      }
    });
  }

  void _say(String? msg) {
    if (msg == null || !mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
  }

  Future<void> _send() async {
    final text = _prompt.text;
    if (text.trim().isEmpty && _files.isEmpty) return;
    HapticFeedback.lightImpact();
    final files = List.of(_files);
    final err = await s.send(text, needsEmulator: _emulator, files: files, onInfo: _say);
    if (err == null) {
      _prompt.clear();
      setState(() => _files.removeWhere(files.contains));
    } else {
      _say(err);
    }
  }

  void _addFile(String name, String mime, List<int> bytes) {
    if (bytes.length > _maxFileBytes) return _say('$name is over 10 MB.');
    if (_files.fold<int>(0, (total, f) => total + f.bytes.length) + bytes.length > 20 * 1024 * 1024) return _say('Attachments must total under 20 MB.');
    if (_files.length >= 6) return _say('Up to 6 files per message.');
    setState(() => _files.add(OutgoingFile(name, mime, bytes)));
  }

  Future<void> _pickImage(ImageSource src) async {
    try {
      final x = await ImagePicker().pickImage(source: src, maxWidth: 2400, maxHeight: 2400, imageQuality: 85);
      if (x == null) return;
      final name = x.name.isEmpty ? 'photo.jpg' : x.name;
      final mime = x.mimeType ?? (name.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg');
      _addFile(name, mime, await x.readAsBytes());
    } catch (_) {
      _say(src == ImageSource.camera ? 'Couldn\'t open the camera.' : 'Couldn\'t open your photos.');
    }
  }

  Future<void> _pickFile() async {
    try {
      final picked = await FilePicker.pickFiles(
        type: FileType.custom,
        allowedExtensions: const ['pdf', 'png', 'jpg', 'jpeg', 'webp', 'mp3', 'mp4', 'txt', 'md', 'json', 'csv', 'log', 'yaml', 'yml'],
      );
      for (final f in picked) {
        final b = await f.xFile.readAsBytes();
        final ext = f.name.contains('.') ? f.name.split('.').last.toLowerCase() : '';
        final mime = switch (ext) {
          'pdf' => 'application/pdf',
          'mp3' => 'audio/mpeg',
          'mp4' => 'video/mp4',
          'png' => 'image/png',
          'jpg' || 'jpeg' => 'image/jpeg',
          'webp' => 'image/webp',
          'json' => 'application/json',
          'csv' => 'text/csv',
          'md' => 'text/markdown',
          'yaml' || 'yml' => 'application/yaml',
          _ => 'text/plain',
        };
        _addFile(f.name, mime, b);
      }
    } catch (_) {
      _say('Couldn\'t open files.');
    }
  }

  /// The + menu: photo, camera, PDF or file, and the emulator switch for jobs that need the shared emulator.
  void _openAttach() {
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      isScrollControlled: true,
      backgroundColor: Palette.page,
      builder: (ctx) => SafeArea(
        child: StatefulBuilder(
          builder: (ctx, setSheet) => SingleChildScrollView(child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              ListTile(
                leading: const Icon(Icons.photo_library_outlined),
                title: const Text('Photo or screenshot'),
                onTap: () {
                  Navigator.pop(ctx);
                  _pickImage(ImageSource.gallery);
                },
              ),
              ListTile(
                leading: const Icon(Icons.photo_camera_outlined),
                title: const Text('Camera'),
                onTap: () {
                  Navigator.pop(ctx);
                  _pickImage(ImageSource.camera);
                },
              ),
              ListTile(
                leading: const Icon(Icons.picture_as_pdf_outlined),
                title: const Text('PDF or file'),
                subtitle: const Text('PDF, image, text, JSON, CSV, Markdown'),
                onTap: () {
                  Navigator.pop(ctx);
                  _pickFile();
                },
              ),
              ListTile(
                leading: const Icon(Icons.content_paste_rounded),
                title: const Text('Paste image'),
                onTap: () {
                  Navigator.pop(ctx);
                  ImageClipboard.paste(onImage:(f)=>_addFile(f.name,f.mime,f.bytes),onError:(message)=>_say(message));
                },
              ),
              const Divider(height: 1),
              SwitchListTile(
                secondary: const Icon(Icons.phone_android_rounded),
                title: const Text('Needs the Android emulator'),
                subtitle: const Text('Waits for the shared emulator so two jobs never use it at once'),
                value: _emulator,
                activeTrackColor: Palette.text,
                onChanged: (v) {
                  setState(() => _emulator = v);
                  setSheet(() {});
                },
              ),
            ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _fileChips() => SizedBox(
    height: 40,
    child: ListView.separated(
      scrollDirection: Axis.horizontal,
      itemCount: _files.length,
      separatorBuilder: (_, _) => const SizedBox(width: 6),
      itemBuilder: (_, i) {
        final f = _files[i];
        return InputChip(
          avatar: Icon(f.isImage ? Icons.image_outlined : (f.mime == 'application/pdf' ? Icons.picture_as_pdf_outlined : Icons.description_outlined), size: 18),
          label: Text(f.name, overflow: TextOverflow.ellipsis),
          onDeleted: () => setState(() => _files.removeAt(i)),
          deleteButtonTooltipMessage: 'Remove ${f.name}',
        );
      },
    ),
  );

  void _setPane(_Pane p) {
    setState(() { _pane = p; _dictating = false; });
    if (p == _Pane.changes && s.diff == null) s.loadDiff();
    if (p == _Pane.terminal && s.terminal == null) s.loadTerminal();
  }

  void _openPermissions() {
    s.loadGrants();
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      backgroundColor: Palette.page,
      builder: (ctx) => ConstrainedBox(
        constraints: BoxConstraints(maxHeight: MediaQuery.of(ctx).size.height * 0.8),
        child: ListenableBuilder(listenable: s, builder: (_, _) => _permissions()),
      ),
    );
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: Listenable.merge([s, widget.controller]),
    builder: (context, _) {
      final session = s.session;
      return Scaffold(
        body: SafeArea(
          bottom: false,
          child: Column(
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(Space.page, 8, Space.page, 0),
                child: Row(
                  children: [
                    RoundIconButton(icon: Icons.arrow_back_rounded, label: 'Back', onTap: () => Navigator.of(context).maybePop()),
                    const SizedBox(width: 12),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            session?.title.isNotEmpty == true ? session!.title : 'Session',
                            style: AppText.title,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                          Text(_subtitle(session), style: AppText.label, maxLines: 1, overflow: TextOverflow.ellipsis),
                        ],
                      ),
                    ),
                    if (s.activeJob != null) StatusChip(s.activeJob!.status) else if (session != null) StatusChip(session.status),
                    const SizedBox(width: 8),
                    RoundIconButton(icon: Icons.verified_user_outlined, label: 'Permissions and remembered approvals', onTap: _openPermissions),
                  ],
                ),
              ),
              _liveBanner(),
              Align(
                alignment: Alignment.centerLeft,
                child: SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  padding: const EdgeInsets.fromLTRB(Space.page, 10, Space.page, 8),
                  child: ChoicePills<_Pane>(
                    options: {
                      _Pane.chat: 'Chat',
                      _Pane.changes: 'Changes',
                      _Pane.terminal: 'Terminal${s.pending.isNotEmpty ? ' · ${s.pending.length} to approve' : ''}',
                    },
                    value: _pane,
                    onChanged: _setPane,
                  ),
                ),
              ),
              Expanded(
                child: switch (_pane) {
                  _Pane.chat => Stack(
                      children: [
                        Positioned.fill(child: _chat()),
                        if (_showScrollBottom)
                          Positioned(
                            right: Space.page,
                            bottom: 12,
                            child: Material(
                              color: Colors.transparent,
                              elevation: 3,
                              shape: const CircleBorder(),
                              shadowColor: Colors.black.withValues(alpha: 0.16),
                              child: RoundIconButton(
                                icon: Icons.arrow_downward_rounded,
                                label: 'Jump to latest message',
                                onTap: _scrollToBottom,
                              ),
                            ),
                          ),
                      ],
                    ),
                  _Pane.changes => _changes(),
                  _Pane.terminal => _terminal(),
                },
              ),
              if (_pane == _Pane.chat && (s.tokenUsage != null || widget.controller.gpt != null))
                TextButton(
                  onPressed: () => showModalBottomSheet<void>(
                    context: context,
                    showDragHandle: true,
                    builder: (_) => SafeArea(
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          if (widget.controller.gpt != null) ...[
                            ListTile(title: const Text('GPT · Amazon Bedrock'), subtitle: Text('${widget.controller.gpt!['note'] ?? ''}')),
                            ListTile(title: const Text('This month'), trailing: Text(bedrockCost(widget.controller.gpt!['month']))),
                            ListTile(title: const Text('Today'), trailing: Text(bedrockCost(widget.controller.gpt!['today']))),
                            if (widget.controller.pricedSessionId == s.sessionId)
                              ListTile(title: const Text('This chat'), trailing: Text(bedrockCost(widget.controller.gpt!['conversation']))),
                          ],
                          for (final entry in {'inputTokens': 'Input', 'cachedInputTokens': 'Cached input', 'outputTokens': 'Output'}.entries)
                            ListTile(title: Text(entry.value), trailing: Text('${s.tokenUsage?[entry.key] ?? 0}')),
                        ],
                      ),
                    ),
                  ),
                  child: Text(_usageLabel()),
                ),
              if (_pane == _Pane.chat) _composer(),
            ],
          ),
        ),
      );
    },
  );

  String _usageLabel() {
    final tokens = s.tokenUsage?['totalTokens'];
    final gpt = widget.controller.gpt;
    final chat = widget.controller.pricedSessionId == s.sessionId ? bedrockCost(gpt?['conversation']) : null;
    final parts = [
      if (tokens != null) 'Usage · $tokens tokens',
      if (chat != null) chat,
      if (tokens == null && gpt != null) 'Usage · ${bedrockCost(gpt['month'])} this month',
    ];
    return parts.isEmpty ? 'Usage' : parts.join(' · ');
  }

  String _subtitle(Session? x) {
    if (x == null) return '';
    final a = widget.controller.agents.where((a) => a.id == x.agent).firstOrNull;
    return [x.project, a == null ? '${x.agent} ${x.model}' : '${a.name} ${a.modelName(x.model)}', PermissionMode.of(x.mode).label, ?x.worktreeBranch].join(' · ');
  }

  Widget _liveBanner() {
    final (String? text, bool retry) = switch (s.live) {
      Live.live => (null, false),
      Live.loading => ('Loading…', false),
      Live.paused => ('Paused while the app was in the background.', true),
      Live.reconnecting => ('Reconnecting… ${s.error ?? ''}'.trim(), true),
      Live.failed => (s.error ?? 'Live updates stopped.', true),
    };
    if (text == null) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.fromLTRB(Space.page, 10, Space.page, 0),
      child: Semantics(
        liveRegion: true,
        child: Container(
          padding: const EdgeInsets.fromLTRB(14, 8, 8, 8),
          decoration: BoxDecoration(color: Palette.surface, borderRadius: BorderRadius.circular(Radii.tile)),
          child: Row(
            children: [
              StatusDot(statusColor(s.live == Live.failed ? 'error' : 'reconnecting'), size: 8),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  text,
                  style: AppText.label.copyWith(color: Palette.text),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              if (retry)
                TextButton(
                  onPressed: s.reconnect,
                  style: TextButton.styleFrom(foregroundColor: Palette.text, minimumSize: const Size(44, 44)),
                  child: const Text('Retry'),
                ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _chat() {
    final items = s.items;
    final rows = <List<TranscriptItem>>[];
    for(final item in items) {
      final previous = rows.lastOrNull?.last;
      if(item.kind==ItemKind.tool && previous?.kind==ItemKind.tool && previous?.jobId==item.jobId){
        rows.last.add(item);
      }else{
        rows.add([item]);
      }
    }
    final loose = s.pending.where((a) => !items.any((i) => i.approvalId == a.id)).toList();
    if (items.isEmpty && loose.isEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(Space.page),
          child: Text(s.live == Live.loading ? '' : 'Ask the agent something to start.', style: AppText.label, textAlign: TextAlign.center),
        ),
      );
    }
    return ListView.builder(
      controller: _scroll,
      padding: const EdgeInsets.fromLTRB(Space.page, 4, Space.page, 16),
      itemCount: rows.length + loose.length,
      itemBuilder: (context, i) {
        if (i >= rows.length) return _approval(loose[i - rows.length]);
        final row=rows[i];
        if(row.length==1) return _item(row.first);
        final failed=row.where((it)=>it.status=='failed'||it.status=='denied').length;
        final running=row.any((it)=>['running','pending','in_progress'].contains(it.status));
        return ExpansionTile(
          key:PageStorageKey('tools-${row.first.seq}'),
          tilePadding:EdgeInsets.zero,
          title:Text('${row.length} actions${failed>0?' · $failed failed':''}${running?' · Working…':''}',style:AppText.label),
          children:row.map(_item).toList(),
        );
      },
    );
  }

  Widget _item(TranscriptItem it) {
    switch (it.kind) {
      case ItemKind.user:
        return Align(
          alignment: Alignment.centerRight,
          child: Container(
            margin: const EdgeInsets.only(top: 10, left: 48),
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
            decoration: BoxDecoration(color: const Color(0xff173e36), borderRadius: BorderRadius.circular(Radii.tile)),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.end,
              mainAxisSize: MainAxisSize.min,
              children: [
                if (it.steered) Text('sent while working', style: AppText.caption.copyWith(color: Palette.page.withValues(alpha: 0.7))),
                if (it.text.isNotEmpty) SelectableText(it.text, style: AppText.body.copyWith(color: Palette.page)),
                for (final f in it.files)
                  Padding(
                    padding: const EdgeInsets.only(top: 4),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(Icons.attach_file_rounded, size: 14, color: Palette.page.withValues(alpha: 0.8)),
                        const SizedBox(width: 4),
                        Flexible(child: Text(f, style: AppText.label.copyWith(color: Palette.page), overflow: TextOverflow.ellipsis)),
                      ],
                    ),
                  ),
              ],
            ),
          ),
        );
      case ItemKind.assistant:
        return Padding(
          padding: const EdgeInsets.symmetric(vertical:10),
          child: Column(crossAxisAlignment:CrossAxisAlignment.start,children:[
            Row(children:[
              Text({'antigravity':'AGY','codex':'Codex','cursor':'Cursor','kiro':'Kiro'}[s.session?.agent]??'Assistant',style:const TextStyle(color:Color(0xff146957),fontWeight:FontWeight.w700)),
              const Spacer(),
              IconButton(tooltip:'Copy reply',icon:const Icon(Icons.copy_outlined,size:17),onPressed:()=>Clipboard.setData(ClipboardData(text:it.text))),
            ]),
            RichReply(it.text,style:AppText.body.copyWith(fontSize:16,height:1.6)),
          ]),
        );
      case ItemKind.tool:
        return Padding(padding: const EdgeInsets.only(top: 8), child: _ToolRow(it));
      case ItemKind.status:
        return Padding(
          padding: const EdgeInsets.only(top: 8),
          child: Row(
            children: [
              StatusDot(statusColor(it.text), size: 7),
              const SizedBox(width: 8),
              Text(it.text, style: AppText.caption),
            ],
          ),
        );
      case ItemKind.approval:
        final a = s.approvals[it.approvalId];
        return a == null ? const SizedBox.shrink() : _approval(a);
      case ItemKind.error:
        return Padding(
          padding: const EdgeInsets.only(top: 8),
          child: Text(it.text, style: AppText.label.copyWith(color: errorRed)),
        );
      case ItemKind.result:
        return Padding(
          padding: const EdgeInsets.only(top: 10),
          child: Container(
            width: double.infinity,
            padding: const EdgeInsets.all(14),
            decoration: BoxDecoration(color: Palette.accent, borderRadius: BorderRadius.circular(Radii.tile)),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(it.title ?? 'Result', style: AppText.cardLabel),
                const SizedBox(height: 4),
                SelectableText(it.text, style: AppText.body),
              ],
            ),
          ),
        );
      case ItemKind.note:
        return Padding(
          padding: const EdgeInsets.only(top: 8),
          child: Text('${it.title}: ${it.text}', style: AppText.label, maxLines: 6, overflow: TextOverflow.ellipsis),
        );
    }
  }

  Widget _approval(Approval a) => Padding(
    padding: const EdgeInsets.only(top: 10),
    child: ApprovalCard(approval: a, busy: s.deciding(a.id), onDecide: (d) async => _say(await s.decide(a, d))),
  );

  /// Session permissions: what the mode allows, and the remembered approvals with Revoke.
  Widget _permissions() {
    final mode = PermissionMode.of(s.session?.mode);
    return ListView(
      shrinkWrap: true,
      padding: EdgeInsets.fromLTRB(Space.page, 0, Space.page, 24 + MediaQuery.of(context).padding.bottom),
      children: [
        Text('Permissions', style: AppText.title),
        const SizedBox(height: 8),
        Text('Mode', style: AppText.cardLabel),
        const SizedBox(height: 8),
        IgnorePointer(
          ignoring: s.changingMode,
          child: Opacity(
            opacity: s.changingMode ? 0.5 : 1,
            child: ChoicePills<PermissionMode>(
              options: {for (final m in PermissionMode.values) m: m.label},
              value: mode,
              onChanged: (m) async {
                final err = await s.setMode(m);
                _say(err ?? (m == PermissionMode.auto ? 'Approve for me is on. Nothing will ask, including risky actions.' : 'Mode: ${m.label}.'));
              },
            ),
          ),
        ),
        const SizedBox(height: 8),
        Text(mode.explain, style: AppText.label),
        const SizedBox(height: 16),
        Text('Remembered approvals (this session)', style: AppText.cardLabel),
        const SizedBox(height: 4),
        Text(
          s.grants.isEmpty
              ? 'None. "Always approve for this session" on a card remembers one exact command or file here. This server remembers it; the agent is still answered "allow once" each time.'
              : 'These exact actions run without asking again in this session only. Revoking applies to the next matching action.',
          style: AppText.label,
        ),
        for (final g in s.grants)
          Padding(
            padding: const EdgeInsets.only(top: 10),
            child: Container(
              padding: const EdgeInsets.fromLTRB(14, 10, 8, 10),
              decoration: BoxDecoration(color: Palette.surface, borderRadius: BorderRadius.circular(Radii.tile)),
              child: Row(
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(g.label, style: AppText.body),
                        Text('used ${g.uses}×', style: AppText.caption),
                      ],
                    ),
                  ),
                  const SizedBox(width: 8),
                  Semantics(
                    button: true,
                    label: 'Revoke: ${g.label}',
                    excludeSemantics: true,
                    child: TextButton(
                      onPressed: s.revoking(g.id) ? null : () async => _say(await s.revoke(g) ?? 'Revoked. The next matching action will ask again.'),
                      style: TextButton.styleFrom(foregroundColor: Palette.text, minimumSize: const Size(64, 44)),
                      child: Text(s.revoking(g.id) ? 'Revoking…' : 'Revoke'),
                    ),
                  ),
                ],
              ),
            ),
          ),
      ],
    );
  }

  bool _dictating = false;

  void _voiceComplete(String draft, String? message) {
    if (!mounted) return;
    setState(() => _dictating = false);
    if (message != null) _say(message);
    if (draft.trim().isEmpty) return;
    final prefix = _prompt.text.isEmpty ? '' : '${_prompt.text}\n';
    final text = prefix + draft.trim();
    _prompt.value = TextEditingValue(text: text, selection: TextSelection.collapsed(offset: text.length));
  }

  Widget _composer() {
    final job = s.activeJob;
    return Container(
      color: Palette.page,
      padding: EdgeInsets.fromLTRB(Space.page, 6, Space.page, 10 + MediaQuery.of(context).padding.bottom),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (job != null)
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: PillButton(
                'Stop ${job.status == 'queued' ? 'queued job' : 'agent'}',
                primary: false,
                icon: Icons.stop_rounded,
                onTap: () async => _say(await s.cancel()),
              ),
            ),
          if (_files.isNotEmpty) ...[_fileChips(), const SizedBox(height: 6)],
          if (_dictating) VoicePrompt(s.voice, onComplete: _voiceComplete) else Row(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: [
              Pressable(
                onTap: _openAttach,
                semanticLabel: _emulator ? 'Attach files (emulator on)' : 'Attach files',
                child: Container(
                  width: 44,
                  height: 48,
                  decoration: BoxDecoration(color: Palette.surface, borderRadius: BorderRadius.circular(Radii.pill)),
                  child: Badge(
                    isLabelVisible: _emulator,
                    smallSize: 8,
                    backgroundColor: Palette.text,
                    child: const Icon(Icons.add_rounded, size: 22, color: Palette.text),
                  ),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: TextField(
                  contentInsertionConfiguration: ImageClipboard.insertion(onImage:(f)=>_addFile(f.name,f.mime,f.bytes),onError:(message)=>_say(message)),
                  contextMenuBuilder: (ctx, state) => ImageClipboard.menu(ctx,state,onImage:(f)=>_addFile(f.name,f.mime,f.bytes),onError:(message)=>_say(message)),
                  controller: _prompt,
                  minLines: 1,
                  maxLines: 6,
                  textInputAction: TextInputAction.newline,
                  style: AppText.body.copyWith(fontSize: 16),
                  decoration: InputDecoration(hintText: job != null ? 'Steer the agent…' : 'Ask the agent…'),
                ),
              ),
              const SizedBox(width: 8),
              IconButton(tooltip: 'Dictate prompt', onPressed: () => setState(() => _dictating = true), icon: const Icon(Icons.mic_none_rounded)),
              Pressable(
                onTap: s.sending ? null : _send,
                semanticLabel: job != null ? 'Send to the running agent' : 'Send',
                child: Container(
                  width: 48,
                  height: 48,
                  decoration: const BoxDecoration(color: Palette.text, shape: BoxShape.circle),
                  child: s.sending
                      ? const Padding(
                          padding: EdgeInsets.all(14),
                          child: CircularProgressIndicator(strokeWidth: 2, color: Palette.page),
                        )
                      : const Icon(Icons.arrow_upward_rounded, color: Palette.page),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }

  static const _maxLines = 3000;
  String _tail(String t) {
    final lines = t.split('\n');
    return lines.length <= _maxLines ? t : '… ${lines.length - _maxLines} earlier lines hidden\n${lines.sublist(lines.length - _maxLines).join('\n')}';
  }

  Widget _changes() {
    final d = s.diff;
    return RefreshIndicator(
      color: Palette.text,
      onRefresh: s.loadDiff,
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(Space.page, 4, Space.page, 40),
        children: [
          if (s.diffError != null) Text(s.diffError!, style: AppText.label.copyWith(color: errorRed)),
          if (d == null && s.diffError == null)
            const Padding(
              padding: EdgeInsets.all(24),
              child: Center(child: CircularProgressIndicator(color: Palette.text)),
            ),
          if (d != null) ...[
            Text([if (d.branch.isNotEmpty) d.branch, ?d.worktree].join(' · '), style: AppText.label),
            const SizedBox(height: 8),
            if (d.files.isEmpty) Text('No changes.', style: AppText.body),
            for (final f in d.files)
              Padding(
                padding: const EdgeInsets.only(bottom: 4),
                child: Row(
                  children: [
                    SizedBox(
                      width: 28,
                      child: Text(f.status, style: mono.copyWith(color: Palette.secondary)),
                    ),
                    Expanded(
                      child: Text(f.path, style: mono, maxLines: 2, overflow: TextOverflow.ellipsis),
                    ),
                  ],
                ),
              ),
            if (d.diff.isNotEmpty) ...[
              const SizedBox(height: 12),
              CodeBlock(
                d.diff.split('\n').length > _maxLines ? '${d.diff.split('\n').take(_maxLines).join('\n')}\n… diff truncated, see the web view' : d.diff,
                lineColor: (l) => l.startsWith('+') && !l.startsWith('+++')
                    ? const Color(0x335ED39A)
                    : l.startsWith('-') && !l.startsWith('---')
                    ? const Color(0x33F2A0B5)
                    : l.startsWith('@@')
                    ? const Color(0x22B9A8FF)
                    : null,
              ),
            ],
          ],
        ],
      ),
    );
  }

  Widget _terminal() {
    final t = s.terminal;
    final pending = s.pending;
    return RefreshIndicator(
      color: Palette.text,
      onRefresh: s.loadTerminal,
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: EdgeInsets.fromLTRB(Space.page, 4, Space.page, 24 + MediaQuery.of(context).padding.bottom),
        children: [
          if (s.terminalError != null) Text(s.terminalError!, style: AppText.label.copyWith(color: errorRed)),
          if (t != null && !t.available) Text(t.reason ?? 'Terminal isn\'t available for this session.', style: AppText.label),
          for (final a in pending) _approval(a),
          const SizedBox(height: 10),
          CodeBlock(s.terminalOutput.isEmpty ? '(no output yet)' : _tail(s.terminalOutput)),
          const SizedBox(height: 12),
          Text('Commands run only after you approve them, or when you chose "Always approve" for that exact command in this session.', style: AppText.caption),
          const SizedBox(height: 6),
          TextField(
            controller: _command,
            style: mono.copyWith(fontSize: 15),
            autocorrect: false,
            enableSuggestions: false,
            decoration: const InputDecoration(hintText: 'e.g. git status'),
            onSubmitted: (_) => _requestCommand(),
          ),
          const SizedBox(height: 8),
          PillButton('Request run', icon: Icons.terminal_rounded, onTap: t != null && !t.available ? null : _requestCommand),
        ],
      ),
    );
  }

  Future<void> _requestCommand() async {
    final err = await s.requestCommand(_command.text);
    if (err == null) {
      _command.clear();
    } else {
      _say(err);
    }
  }
}

class _ToolRow extends StatefulWidget {
  const _ToolRow(this.item);
  final TranscriptItem item;
  @override
  State<_ToolRow> createState() => _ToolRowState();
}

class _ToolRowState extends State<_ToolRow> {
  bool _open = false;
  @override
  Widget build(BuildContext context) {
    final it = widget.item;
    final hasDetail = it.detail != null && it.detail!.isNotEmpty;
    return Pressable(
      onTap: hasDetail ? () => setState(() => _open = !_open) : null,
      semanticLabel: 'Tool ${it.text}',
      child: Container(
        width: double.infinity,
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        decoration: BoxDecoration(color: Palette.surface, borderRadius: BorderRadius.circular(Radii.tile)),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                const Icon(Icons.build_outlined, size: 16, color: Palette.secondary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    it.text,
                    style: AppText.label.copyWith(color: Palette.text),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                if (it.status != null) ...[
                  const SizedBox(width: 6),
                  StatusDot(statusColor(it.status!), size: 8),
                  const SizedBox(width: 4),
                  Text(it.status!, style: AppText.caption),
                ],
                if (hasDetail) Icon(_open ? Icons.expand_less_rounded : Icons.expand_more_rounded, size: 18, color: Palette.secondary),
              ],
            ),
            if (_open && hasDetail) ...[const SizedBox(height: 6), Text(it.detail!, style: mono, maxLines: 40, overflow: TextOverflow.ellipsis)],
          ],
        ),
      ),
    );
  }
}

/// Pending approvals get Approve once / Always approve for this session (only when the server can remember the
/// exact scope) / Deny; decided ones show their outcome.
class ApprovalCard extends StatefulWidget {
  const ApprovalCard({super.key, required this.approval, required this.onDecide, this.busy = false});
  final Approval approval;
  final Future<void> Function(ApprovalDecision d) onDecide;

  /// A decision for this card is already in flight (e.g. from a rebuild); all buttons stay disabled.
  final bool busy;
  @override
  State<ApprovalCard> createState() => _ApprovalCardState();
}

class _ApprovalCardState extends State<ApprovalCard> {
  ApprovalDecision? _busy; // which button is waiting

  Future<void> _go(ApprovalDecision d) async {
    if (_busy != null || widget.busy) return;
    setState(() => _busy = d);
    HapticFeedback.mediumImpact();
    try {
      await widget.onDecide(d);
    } finally {
      if (mounted) setState(() => _busy = null);
    }
  }

  static String outcome(Approval a) => switch ((a.status, a.decision)) {
    ('approved', 'grant') => 'Approved automatically by your remembered approval for this session.',
    ('approved', 'always') => 'Approved and remembered for this session: ${a.scopeLabel}',
    ('approved', _) => 'Approved once.',
    ('denied', _) => 'Denied.',
    ('expired', _) => 'Expired before a decision.',
    _ => '',
  };

  @override
  Widget build(BuildContext context) {
    final a = widget.approval;
    final high = a.risk == 'high';
    final locked = _busy != null || widget.busy;
    final done = outcome(a);
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: a.pending ? (high ? const Color(0xFFFBE3EA) : Palette.accent) : Palette.surface,
        borderRadius: BorderRadius.circular(Radii.tile),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(a.pending ? Icons.front_hand_outlined : Icons.check_circle_outline_rounded, size: 18),
              const SizedBox(width: 8),
              Expanded(child: Text(a.title, style: AppText.cardLabel)),
              StatusChip(a.decision == 'grant' ? 'remembered' : a.status),
            ],
          ),
          const SizedBox(height: 4),
          Text([a.kind, if (a.risk.isNotEmpty) '${a.risk} risk'].where((x) => x.isNotEmpty).join(' · '), style: AppText.label),
          if (a.detail.isNotEmpty) ...[
            const SizedBox(height: 8),
            ConstrainedBox(
              constraints: const BoxConstraints(maxHeight: 220),
              child: SingleChildScrollView(child: CodeBlock(a.detail)),
            ),
          ],
          if (a.pending) ...[
            if (a.rememberable || a.scopeReason.isNotEmpty) ...[
              const SizedBox(height: 8),
              Text(
                a.rememberable
                    ? 'Always approve covers only: ${a.scopeLabel}, in this session. Anything else still asks. This server remembers it; the agent is still answered "allow once" each time. Revoke under Permissions.'
                    : 'Approve once only: ${a.scopeReason}.',
                style: AppText.label.copyWith(color: Palette.text),
              ),
            ],
            const SizedBox(height: 10),
            Row(
              children: [
                Expanded(
                  child: PillButton('Deny', primary: false, busy: _busy == ApprovalDecision.deny, onTap: locked ? null : () => _go(ApprovalDecision.deny)),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: PillButton('Approve once', busy: _busy == ApprovalDecision.once, onTap: locked ? null : () => _go(ApprovalDecision.once)),
                ),
              ],
            ),
            if (a.rememberable) ...[
              const SizedBox(height: 8),
              SizedBox(
                width: double.infinity,
                child: PillButton(
                  'Always approve for this session',
                  primary: false,
                  busy: _busy == ApprovalDecision.always,
                  onTap: locked ? null : () => _go(ApprovalDecision.always),
                ),
              ),
            ],
          ] else if (done.isNotEmpty) ...[
            const SizedBox(height: 6),
            Text(done, style: AppText.label),
          ],
        ],
      ),
    );
  }
}
