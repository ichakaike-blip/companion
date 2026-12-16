import 'package:companion/ui/rich_reply.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets('two columns fit a phone and preserve emphasis, escaped pipes and alignment', (t) async {
    await t.pumpWidget(const MaterialApp(home: Scaffold(body: SizedBox(width: 290,child: RichReply(
      'Summary\n| Problem | Improvement |\n|---|---:|\n| Duplicate **commands** | One expandable group |\n| a\\|b | `x|y` |\nAfter',
      style: TextStyle(fontSize:16))))));
    expect(t.getSize(find.byType(Table)).width,290);
    expect(find.text('a|b',findRichText:true), findsOneWidget);
    expect(find.text('x|y',findRichText:true), findsOneWidget);
    expect(find.text('After',findRichText:true), findsOneWidget);
    expect(t.takeException(),isNull);
  });
  testWidgets('wide tables scroll locally, fenced pipes stay code', (t) async {
    await t.pumpWidget(const MaterialApp(home: Scaffold(body: SizedBox(width: 300,child: RichReply(
      'a|b|c|d\n---|:---:|---|---\n1|2|3|4\n\n```\nx|y\n---|---\n```',style:TextStyle(fontSize:16))))));
    expect(find.byType(Table),findsOneWidget);
    expect(t.getSize(find.byType(Table)).width, greaterThan(300));
    expect(find.text('x|y\n---|---'),findsOneWidget);
    expect(t.takeException(),isNull);
  });
}
