import 'dart:convert';

import 'package:flutter/material.dart';

import '../ui/pressable.dart';
import '../ui/theme.dart';
import '../ui/widgets.dart';
import 'client.dart';
import 'coding_widgets.dart';
import 'controller.dart';
import 'models.dart';

/// Results from finished jobs with their artifacts. Text and images open in the app (fetched with the
/// in-memory session); other types are only listed.
class ResultsScreen extends StatefulWidget {
  const ResultsScreen({super.key, required this.controller});
  final CodingController controller;
  @override
  State<ResultsScreen> createState() => _ResultsScreenState();
}

class _ResultsScreenState extends State<ResultsScreen> {
  CodingController get c => widget.controller;

  @override
  void initState() {
    super.initState();
    c.loadResults();
  }

  Future<void> _open(Artifact a) async {
    final client = c.client;
    if (client == null) return;
    if (!a.isText && !a.isImage) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('${a.mime} files open on the web view.')));
      return;
    }
    await Navigator.of(context).push(MaterialPageRoute(builder: (_) => _ArtifactView(client: client, artifact: a)));
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    body: ListenableBuilder(
      listenable: c,
      builder: (context, _) {
        final r = c.results;
        return PageList(
          onRefresh: c.loadResults,
          children: [
            PageTitle('Results', trailing: RoundIconButton(icon: Icons.close_rounded, label: 'Close', onTap: () => Navigator.of(context).pop())),
            const SizedBox(height: 16),
            if (c.resultsError != null) Text(c.resultsError!, style: AppText.label.copyWith(color: errorRed)),
            if (r == null && c.resultsError == null) const Center(child: CircularProgressIndicator(color: Palette.text)),
            if (r != null && r.isEmpty) Text('No results yet.', style: AppText.label),
            for (final x in r ?? const <ResultItem>[])
              Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: SurfaceCard(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Expanded(child: Text(x.title.isEmpty ? 'Result' : x.title, style: AppText.bodyStrong)),
                          StatusChip(x.status),
                        ],
                      ),
                      if (x.summary.isNotEmpty) ...[const SizedBox(height: 6), Text(x.summary, style: AppText.body)],
                      for (final a in x.artifacts)
                        Padding(
                          padding: const EdgeInsets.only(top: 8),
                          child: Pressable(
                            onTap: () => _open(a),
                            semanticLabel: 'Open ${a.label}',
                            child: Container(
                              constraints: const BoxConstraints(minHeight: 44),
                              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                              decoration: BoxDecoration(color: Palette.page, borderRadius: BorderRadius.circular(Radii.tile)),
                              child: Row(
                                children: [
                                  Icon(a.isImage ? Icons.image_outlined : Icons.description_outlined, size: 20),
                                  const SizedBox(width: 10),
                                  Expanded(child: Text(a.label, style: AppText.label.copyWith(color: Palette.text), maxLines: 1, overflow: TextOverflow.ellipsis)),
                                  Text(a.mime, style: AppText.caption),
                                ],
                              ),
                            ),
                          ),
                        ),
                    ],
                  ),
                ),
              ),
          ],
        );
      },
    ),
  );
}

class _ArtifactView extends StatefulWidget {
  const _ArtifactView({required this.client, required this.artifact});
  final CodingClient client;
  final Artifact artifact;
  @override
  State<_ArtifactView> createState() => _ArtifactViewState();
}

class _ArtifactViewState extends State<_ArtifactView> {
  late final _bytes = widget.client.artifact(widget.artifact);
  Artifact get artifact => widget.artifact;

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: Text(artifact.label, style: AppText.title)),
    body: FutureBuilder(
      future: _bytes,
      builder: (context, snap) {
        if (snap.hasError) {
          return Padding(padding: const EdgeInsets.all(Space.page), child: Text('Couldn\'t load it: ${snap.error}', style: AppText.label.copyWith(color: errorRed)));
        }
        if (!snap.hasData) return const Center(child: CircularProgressIndicator(color: Palette.text));
        if (artifact.isImage) return InteractiveViewer(child: Center(child: Image.memory(snap.data!)));
        return ListView(
          padding: const EdgeInsets.all(Space.page),
          children: [CodeBlock(utf8.decode(snap.data!, allowMalformed: true))],
        );
      },
    ),
  );
}
