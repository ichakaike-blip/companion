import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:image_picker/image_picker.dart';

import '../config.dart';
import '../ui/pressable.dart';
import '../ui/rich_reply.dart';
import '../ui/theme.dart';
import 'controller.dart';

/// The assistant sheet. Slides up from the bottom (320 ms, drawer curve) and closes faster (220 ms).
/// Typing and voice work in the same conversation; Apply cards sit under the reply that made them.
class AssistantPanel extends StatefulWidget {
  const AssistantPanel({super.key});
  @override
  State<AssistantPanel> createState() => _AssistantPanelState();
}

class _AssistantPanelState extends State<AssistantPanel> {
  final _ctrl = AssistantController.instance;
  final _text = TextEditingController();
  final _scroll = ScrollController();
  bool _showScrollBottom = false;

  @override
  void initState() {
    super.initState();
    _ctrl.addListener(_changed);
    _ctrl.restore();
    _scroll.addListener(_onScroll);
    // Mic turns into a send arrow as soon as there's text.
    _text.addListener(() {
      final has = _text.text.trim().isNotEmpty;
      if (has != _hasText) setState(() => _hasText = has);
    });
  }

  bool _hasText = false;

  // ---- attachments ----
  final _pending = <Attachment>[];
  final _images = ImagePicker();
  bool _pickerOpen = false;
  String? _attachNote;
  static const _maxImageBytes = 4 * 1024 * 1024;
  static const _maxPdfBytes = 10 * 1024 * 1024;

  int get _room => Attachment.maxPerMessage - _pending.length;

  void _togglePicker() => setState(() {
    _pickerOpen = !_pickerOpen && _room > 0;
    _attachNote = _room > 0 ? null : 'Up to ${Attachment.maxPerMessage} files per message.';
  });

  Future<void> _pick(Future<void> Function() picker) async {
    setState(() => _pickerOpen = false);
    try {
      await picker();
    } catch (_) {
      setState(() => _attachNote = 'Couldn\'t open that. Try again.');
    }
  }

  // Photos are shrunk on the phone: faster to send and cheaper for the model.
  Future<void> _camera() async {
    final x = await _images.pickImage(source: ImageSource.camera, maxWidth: 1600, maxHeight: 1600, imageQuality: 82);
    if (x != null) await _addImage(x);
  }

  Future<void> _gallery() async {
    final xs = _room >= 2
        ? await _images.pickMultiImage(maxWidth: 1600, maxHeight: 1600, imageQuality: 82, limit: _room)
        : [?await _images.pickImage(source: ImageSource.gallery, maxWidth: 1600, maxHeight: 1600, imageQuality: 82)];
    for (final x in xs.take(_room)) {
      await _addImage(x);
    }
  }

  Future<void> _pdf() async {
    final f = await FilePicker.pickFile(type: FileType.custom, allowedExtensions: ['pdf']);
    if (f == null) return;
    final bytes = await f.xFile.readAsBytes();
    if (bytes.length > _maxPdfBytes) return setState(() => _attachNote = '${f.name} is over 10 MB.');
    setState(() {
      _pending.add(Attachment.pdf(bytes, f.name));
      _attachNote = null;
    });
  }

  Future<void> _addImage(XFile x) async {
    final name = x.name.toLowerCase();
    final mime = name.endsWith('.png')
        ? 'image/png'
        : name.endsWith('.webp')
        ? 'image/webp'
        : (name.endsWith('.jpg') || name.endsWith('.jpeg'))
        ? 'image/jpeg'
        : null;
    if (mime == null) return setState(() => _attachNote = 'Only JPEG, PNG or WebP photos.');
    final bytes = await x.readAsBytes();
    if (bytes.length > _maxImageBytes) return setState(() => _attachNote = 'That photo is too large.');
    setState(() {
      _pending.add(Attachment.image(bytes, mime, x.name));
      _attachNote = null;
    });
  }

  @override
  void dispose() {
    _ctrl.removeListener(_changed);
    _scroll.removeListener(_onScroll);
    _text.dispose();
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

  void _changed() {
    setState(() {});
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (_scroll.hasClients) {
        _scroll.animateTo(_scroll.position.maxScrollExtent, duration: const Duration(milliseconds: 200), curve: Motion.easeOut);
        _onScroll();
      }
    });
  }

  void _send() {
    final t = _text.text;
    final files = List.of(_pending);
    if (t.trim().isEmpty && files.isEmpty) return;
    // Only clear the draft once the message is accepted (not while a reply is still coming).
    if (!_ctrl.send(t, attachments: files)) {
      setState(() => _attachNote = '${AppConfig.assistantName} is still replying. Your message is kept.');
      return;
    }
    _text.clear();
    setState(() {
      _pending.clear();
      _pickerOpen = false;
      _attachNote = null;
    });
  }

  @override
  Widget build(BuildContext context) {
    final open = _ctrl.panelOpen;
    final mq = MediaQuery.of(context);
    final reduced = Motion.reduced(context);
    return IgnorePointer(
      ignoring: !open,
      child: Stack(
        children: [
          // Scrim
          AnimatedOpacity(
            opacity: open ? 1 : 0,
            duration: open ? Motion.sheetIn : Motion.sheetOut,
            curve: Motion.easeOut,
            child: GestureDetector(
              onTap: _ctrl.closePanel,
              child: Container(color: Colors.black.withValues(alpha: 0.28)),
            ),
          ),
          AnimatedPositioned(
            duration: reduced ? Duration.zero : (open ? Motion.sheetIn : Motion.sheetOut),
            curve: open ? Motion.drawer : Motion.easeOut,
            left: 0,
            right: 0,
            bottom: open ? 0 : -mq.size.height,
            height: mq.size.height * 0.78,
            child: GestureDetector(
              onVerticalDragEnd: (d) {
                if ((d.primaryVelocity ?? 0) > 400) _ctrl.closePanel(); // a quick flick down closes it
              },
              child: Container(
                decoration: const BoxDecoration(
                  color: Palette.page,
                  borderRadius: BorderRadius.vertical(top: Radius.circular(Radii.hero)),
                ),
                padding: EdgeInsets.only(bottom: mq.viewInsets.bottom > 0 ? mq.viewInsets.bottom : mq.padding.bottom),
                child: Column(
                  children: [
                    const SizedBox(height: 10),
                    Container(
                      width: 36,
                      height: 4,
                      decoration: BoxDecoration(color: Palette.surfacePressed, borderRadius: BorderRadius.circular(2)),
                    ),
                    _header(),
                    Expanded(
                      child: Stack(
                        children: [
                          Positioned.fill(child: _showHistory ? _historyList() : _conversation()),
                          if (!_showHistory && _showScrollBottom)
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
                    ),
                    if (_ctrl.error != null)
                      Padding(
                        padding: const EdgeInsets.fromLTRB(Space.page, 0, Space.page, 8),
                        child: Text(_ctrl.error!, style: AppText.label.copyWith(color: const Color(0xFFB4233C))),
                      ),
                    _composer(),
                  ],
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  bool _showHistory = false;

  Widget _historyList() {
    final h = _ctrl.history;
    if (h.isEmpty) return Center(child: Text('No past conversations yet.', style: AppText.label));
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    String when(DateTime d) =>
        '${d.day} ${months[d.month - 1]}, ${d.hour.toString().padLeft(2, '0')}:${d.minute.toString().padLeft(2, '0')}';
    return ListView.separated(
      padding: const EdgeInsets.fromLTRB(Space.page, 8, Space.page, 12),
      itemCount: h.length,
      separatorBuilder: (_, _) => const SizedBox(height: 8),
      itemBuilder: (_, i) {
        final c = h[i];
        return Dismissible(
          key: ObjectKey(c),
          direction: DismissDirection.endToStart,
          onDismissed: (_) => _ctrl.deleteConversation(c),
          background: Container(
            alignment: Alignment.centerRight,
            padding: const EdgeInsets.only(right: 20),
            decoration: BoxDecoration(color: Palette.alert, borderRadius: BorderRadius.circular(Radii.tile)),
            child: const Icon(Icons.delete_outline_rounded),
          ),
          child: Pressable(
            onTap: () {
              _ctrl.openConversation(c);
              setState(() => _showHistory = false);
            },
            child: Container(
              padding: const EdgeInsets.all(14),
              decoration: BoxDecoration(color: Palette.surface, borderRadius: BorderRadius.circular(Radii.tile)),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(c.title, style: AppText.bodyStrong, maxLines: 2, overflow: TextOverflow.ellipsis),
                  const SizedBox(height: 4),
                  Text('${when(c.started)} · ${c.messages.length} messages', style: AppText.label),
                ],
              ),
            ),
          ),
        );
      },
    );
  }

  Widget _header() => Padding(
    padding: const EdgeInsets.fromLTRB(Space.page, 12, 12, 8),
    child: Row(
      children: [
        Text(AppConfig.assistantName, style: AppText.title),
        const SizedBox(width: 8),
        Expanded(child: Text(_status(), style: AppText.label, maxLines: 1, overflow: TextOverflow.ellipsis)),
        const SizedBox(width: 8),
        if (!_showHistory && _ctrl.messages.isNotEmpty) ...[
          _NewChatButton(onTap: _ctrl.canStartNewChat ? _ctrl.newChat : null),
          const SizedBox(width: 8),
        ],
        if (!_ctrl.voiceActive) ...[
          RoundIconButton(
            icon: _showHistory ? Icons.chat_bubble_outline_rounded : Icons.history_rounded,
            label: _showHistory ? 'Back to chat' : 'History',
            onTap: () => setState(() => _showHistory = !_showHistory),
          ),
          const SizedBox(width: 8),
        ],
        RoundIconButton(icon: Icons.keyboard_arrow_down_rounded, label: 'Close', onTap: _ctrl.closePanel),
      ],
    ),
  );

  String _status() => switch (_ctrl.voice) {
    VoiceState.connecting => 'connecting…',
    VoiceState.listening => _ctrl.voiceThinking ? 'thinking…' : 'listening',
    VoiceState.speaking => 'speaking · tap mic to interrupt',
    VoiceState.idle => _ctrl.thinking ? 'thinking…' : '',
  };

  Widget _conversation() {
    final msgs = _ctrl.messages;
    if (msgs.isEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 40),
          child: Text(
            'Tap the mic and talk, or type.\nYou\'re on ${_ctrl.pageContext}.',
            textAlign: TextAlign.center,
            style: AppText.label,
          ),
        ),
      );
    }
    return ListView.builder(
      controller: _scroll,
      padding: const EdgeInsets.fromLTRB(Space.page, 8, Space.page, 12),
      itemCount: msgs.length + (_ctrl.thinking ? 1 : 0),
      itemBuilder: (context, i) {
        if (i == msgs.length) {
          return Padding(
            padding: const EdgeInsets.only(top: 6),
            child: Text('…', style: AppText.label),
          );
        }
        return _MessageView(msg: msgs[i], onResolve: _ctrl.resolve);
      },
    );
  }

  Widget _composer() {
    final listening = _ctrl.voiceActive;
    final sendMode = _hasText || _pending.isNotEmpty;
    return Padding(
      padding: const EdgeInsets.fromLTRB(Space.page, 4, Space.page, 12),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (_pending.isNotEmpty)
            SizedBox(
              height: 72,
              child: ListView.separated(
                scrollDirection: Axis.horizontal,
                padding: const EdgeInsets.only(bottom: 8),
                itemCount: _pending.length,
                separatorBuilder: (_, _) => const SizedBox(width: 8),
                itemBuilder: (_, i) => _AttachmentThumb(a: _pending[i], size: 64, onRemove: () => setState(() => _pending.removeAt(i))),
              ),
            ),
          if (_attachNote != null)
            Padding(
              padding: const EdgeInsets.only(bottom: 6),
              child: Text(_attachNote!, style: AppText.label),
            ),
          // Source choices slide open above the input; 160 ms, ease-out.
          AnimatedSize(
            duration: Motion.reduced(context) ? Duration.zero : const Duration(milliseconds: 160),
            curve: Motion.easeOut,
            alignment: Alignment.bottomLeft,
            child: !_pickerOpen
                ? const SizedBox(width: double.infinity)
                : Padding(
                    padding: const EdgeInsets.only(bottom: 8),
                    child: Row(
                      children: [
                        _source(Icons.photo_camera_outlined, 'Camera', () => _pick(_camera)),
                        const SizedBox(width: 8),
                        _source(Icons.photo_library_outlined, 'Photos', () => _pick(_gallery)),
                        const SizedBox(width: 8),
                        _source(Icons.picture_as_pdf_outlined, 'PDF', () => _pick(_pdf)),
                      ],
                    ),
                  ),
          ),
          Row(
            children: [
              Pressable(
                onTap: () {
                  HapticFeedback.selectionClick();
                  _togglePicker();
                },
                semanticLabel: _pickerOpen ? 'Close attach options' : 'Attach a photo or PDF',
                child: Container(
                  width: 44,
                  height: 44,
                  decoration: const BoxDecoration(color: Palette.surface, shape: BoxShape.circle),
                  // The + turns into an × while the options are open.
                  child: AnimatedRotation(
                    turns: _pickerOpen ? 0.125 : 0,
                    duration: const Duration(milliseconds: 160),
                    curve: Motion.easeOut,
                    child: const Icon(Icons.add_rounded, color: Palette.text, size: 24),
                  ),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: TextField(
                  controller: _text,
                  style: AppText.body.copyWith(fontSize: 16), // 16 sp minimum for inputs
                  textInputAction: TextInputAction.send,
                  minLines: 1,
                  maxLines: 4,
                  onSubmitted: (_) => _send(),
                  decoration: InputDecoration(
                    hintText: _pending.isNotEmpty
                        ? 'Add a note (optional)'
                        : (listening ? 'Type while you talk…' : 'Message ${AppConfig.assistantName}'),
                  ),
                ),
              ),
              const SizedBox(width: 10),
              Pressable(
                onTap: () {
                  HapticFeedback.lightImpact();
                  if (sendMode) {
                    _send();
                  } else {
                    _ctrl.micPressed();
                  }
                },
                semanticLabel: sendMode
                    ? 'Send'
                    : (_ctrl.voice == VoiceState.speaking ? 'Interrupt' : (listening ? 'Stop talking' : 'Talk')),
                child: AnimatedContainer(
                  duration: const Duration(milliseconds: 160),
                  curve: Motion.easeOut,
                  width: 48,
                  height: 48,
                  decoration: BoxDecoration(color: !sendMode && listening ? Palette.accentDeep : Palette.text, shape: BoxShape.circle),
                  child: AnimatedSwitcher(
                    duration: const Duration(milliseconds: 140),
                    transitionBuilder: (c, a) => FadeTransition(
                      opacity: a,
                      child: ScaleTransition(scale: Tween(begin: 0.85, end: 1.0).animate(a), child: c),
                    ),
                    child: Icon(
                      sendMode
                          ? Icons.arrow_upward_rounded
                          : (_ctrl.voice == VoiceState.speaking
                                ? Icons.pan_tool_alt_outlined
                                : (listening ? Icons.stop_rounded : Icons.mic_none_rounded)),
                      key: ValueKey(sendMode ? 'send' : '${_ctrl.voice}'),
                      color: !sendMode && listening ? Palette.text : Palette.page,
                      size: 22,
                    ),
                  ),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _source(IconData icon, String label, VoidCallback onTap) => Pressable(
    onTap: () {
      HapticFeedback.selectionClick();
      onTap();
    },
    semanticLabel: label,
    child: Container(
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
      decoration: BoxDecoration(color: Palette.surface, borderRadius: BorderRadius.circular(Radii.pill)),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 18, color: Palette.text),
          const SizedBox(width: 6),
          Text(
            label,
            style: AppText.label.copyWith(color: Palette.text, fontWeight: FontWeight.w600),
          ),
        ],
      ),
    ),
  );
}

/// A photo thumbnail or a PDF tile. With [onRemove] it shows an × (the composer); without, it's read-only (a sent message).
/// Labelled so it reads as "start over" at a glance; dims while a reply is still coming.
class _NewChatButton extends StatelessWidget {
  const _NewChatButton({required this.onTap});
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) => Pressable(
    onTap: onTap == null
        ? null
        : () {
            HapticFeedback.lightImpact();
            onTap!();
          },
    semanticLabel: 'New chat',
    child: AnimatedOpacity(
      opacity: onTap == null ? 0.4 : 1,
      duration: const Duration(milliseconds: 150),
      child: Container(
        height: 44,
        padding: const EdgeInsets.symmetric(horizontal: 14),
        decoration: BoxDecoration(color: Palette.surface, borderRadius: BorderRadius.circular(Radii.pill)),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Icon(Icons.add_rounded, size: 18, color: Palette.text),
            const SizedBox(width: 6),
            Text('New chat', style: AppText.label.copyWith(color: Palette.text, fontWeight: FontWeight.w600)),
          ],
        ),
      ),
    ),
  );
}

class _AttachmentThumb extends StatelessWidget {
  const _AttachmentThumb({required this.a, required this.size, this.onRemove});
  final Attachment a;
  final double size;
  final VoidCallback? onRemove;

  @override
  Widget build(BuildContext context) {
    final tile = ClipRRect(
      borderRadius: BorderRadius.circular(Radii.tile),
      child: a.kind == 'image' && a.bytes.isEmpty
          // History keeps names, not photos.
          ? Container(
              width: size,
              height: size,
              color: Palette.surface,
              child: const Icon(Icons.image_outlined, color: Palette.secondary),
            )
          : a.kind == 'image'
          ? Image.memory(a.bytes, width: size, height: size, fit: BoxFit.cover, cacheWidth: (size * 3).round())
          : Container(
              width: size * 1.9,
              height: size,
              color: Palette.surface,
              padding: const EdgeInsets.symmetric(horizontal: 10),
              child: Row(
                children: [
                  const Icon(Icons.picture_as_pdf_outlined, size: 22, color: Palette.text),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      a.name,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: AppText.label.copyWith(color: Palette.text),
                    ),
                  ),
                ],
              ),
            ),
    );
    if (onRemove == null) return tile;
    return Stack(
      clipBehavior: Clip.none,
      children: [
        tile,
        Positioned(
          top: -6,
          right: -6,
          child: Pressable(
            onTap: onRemove,
            semanticLabel: 'Remove ${a.name}',
            // 32 px hit area around a 22 px dot.
            child: SizedBox(
              width: 32,
              height: 32,
              child: Center(
                child: Container(
                  width: 22,
                  height: 22,
                  decoration: const BoxDecoration(color: Palette.text, shape: BoxShape.circle),
                  child: const Icon(Icons.close_rounded, size: 14, color: Palette.page),
                ),
              ),
            ),
          ),
        ),
      ],
    );
  }
}

class _MessageView extends StatelessWidget {
  const _MessageView({required this.msg, required this.onResolve});
  final ChatMessage msg;
  final void Function(Proposal, bool) onResolve;

  @override
  Widget build(BuildContext context) {
    final mine = msg.role == 'user';
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 5),
      child: Column(
        crossAxisAlignment: mine ? CrossAxisAlignment.end : CrossAxisAlignment.start,
        children: [
          if (msg.attachments.isNotEmpty)
            Padding(
              padding: EdgeInsets.only(bottom: msg.text.isNotEmpty ? 6 : 0),
              child: Wrap(
                alignment: mine ? WrapAlignment.end : WrapAlignment.start,
                spacing: 6,
                runSpacing: 6,
                children: [for (final a in msg.attachments) _AttachmentThumb(a: a, size: msg.attachments.length == 1 ? 160 : 96)],
              ),
            ),
          if (msg.text.isNotEmpty)
            Container(
              constraints: BoxConstraints(maxWidth: MediaQuery.of(context).size.width * 0.78),
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
              decoration: BoxDecoration(color: mine ? Palette.text : Palette.surface, borderRadius: BorderRadius.circular(Radii.tile)),
              child: mine
                  ? SelectableText(msg.text, style: AppText.body.copyWith(color: Palette.page))
                  : RichReply(msg.text, style: AppText.body.copyWith(color: Palette.text)),
            ),
          for (final p in msg.proposals) _ApplyCard(p: p, onResolve: onResolve),
          if (msg.failed)
            Pressable(
              onTap: () => AssistantController.instance.retry(msg),
              semanticLabel: 'Retry sending',
              child: Padding(
                padding: const EdgeInsets.only(top: 6),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    const Icon(Icons.refresh_rounded, size: 16, color: Palette.secondary),
                    const SizedBox(width: 4),
                    Text('Not sent · Retry', style: AppText.label),
                  ],
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class _ApplyCard extends StatelessWidget {
  const _ApplyCard({required this.p, required this.onResolve});
  final Proposal p;
  final void Function(Proposal, bool) onResolve;

  @override
  Widget build(BuildContext context) {
    final pending = p.status == 'pending';
    final busy = p.status == 'applying' || p.status == 'dismissing';
    return Container(
      margin: const EdgeInsets.only(top: 8),
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(color: pending || busy ? Palette.accent : Palette.surface, borderRadius: BorderRadius.circular(Radii.tile)),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(p.summary, style: AppText.bodyStrong),
          const SizedBox(height: 10),
          if (pending && p.error != null)
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: Text(p.error!, style: AppText.label),
            ),
          if (pending)
            Row(
              children: [
                _pill('Apply', Palette.text, Palette.page, () => onResolve(p, true)),
                const SizedBox(width: 8),
                _pill('Dismiss', Palette.page, Palette.text, () => onResolve(p, false)),
              ],
            )
          else
            Text(switch (p.status) {
              'applying' => 'Saving…',
              'dismissing' => 'Dismissing…',
              'applied' => 'Applied',
              'dismissed' => 'Dismissed',
              _ => p.error ?? 'Failed',
            }, style: AppText.label),
        ],
      ),
    );
  }

  Widget _pill(String t, Color bg, Color fg, VoidCallback onTap) => Pressable(
    onTap: () {
      HapticFeedback.selectionClick();
      onTap();
    },
    child: Container(
      padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 10),
      decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(Radii.pill)),
      child: Text(
        t,
        style: AppText.label.copyWith(color: fg, fontWeight: FontWeight.w600),
      ),
    ),
  );
}
