import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'assistant/controller.dart';
import 'coding/coding_screen.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'data/device.dart';
import 'data/notifications.dart';
import 'screens/end_of_day.dart';
import 'screens/goals.dart';
import 'screens/inbox.dart';
import 'screens/meals.dart';
import 'screens/move.dart';
import 'screens/today.dart';
import 'ui/pressable.dart';
import 'ui/theme.dart';

/// Six tabs, no labels; the active one is a black pill. Tab switches don't animate (used dozens of times a day).
class Shell extends StatefulWidget {
  const Shell({super.key});
  @override
  State<Shell> createState() => _ShellState();
}

class _ShellState extends State<Shell> {
  int _tab = 0;
  final _visited = <int>{0};
  final _inboxKey = GlobalKey<InboxScreenState>();
  final _moveKey = GlobalKey<MoveScreenState>();
  final _mealsKey = GlobalKey<MealsScreenState>();
  final _goalsKey = GlobalKey<GoalsScreenState>();
  final _codingKey = GlobalKey<CodingScreenState>();
  static const _names = ['Today', 'Move', 'Meals', 'Inbox', 'Goals', 'Coding'];
  static const _icons = [
    Icons.grid_view_rounded,
    Icons.directions_walk_rounded,
    Icons.restaurant_rounded,
    Icons.inbox_rounded,
    Icons.flag_outlined,
    Icons.code_rounded,
  ];

  @override
  void initState() {
    super.initState();
    // Where a notification or the bubble over other apps takes you.
    Notifications.instance.onOpen = (open) {
      if (!mounted) return;
      switch (open) {
        case 'end_of_day':
          Navigator.of(context).popUntil((r) => r.isFirst);
          Navigator.of(context).push(MaterialPageRoute(builder: (_) => const EndOfDayScreen()));
        case 'weigh_in':
          Navigator.of(context).popUntil((r) => r.isFirst);
          _go(1);
        case 'schedule':
          Navigator.of(context).popUntil((r) => r.isFirst);
          _go(0);
        default:
          Navigator.of(context).popUntil((r) => r.isFirst);
          _go(3);
      }
    };
    Device.instance
      ..onLaunchAction = _onLaunchAction
      ..listen();
    WidgetsBinding.instance.addPostFrameCallback((_) async {
      // Each step on its own: one failing mustn't skip the others.
      try {
        await Notifications.instance.init();
        await Notifications.instance.scheduleTimetable();
      } catch (_) {}
      final a = await Device.instance.takeLaunchAction();
      if (a != null) _onLaunchAction(a);
      // Keep the bubble over other apps running if it was switched on.
      if ((await SharedPreferences.getInstance()).getBool('bubble.overApps') == true && await Device.instance.canDrawOverlays()) {
        await Device.instance.showBubble();
      }
    });
  }

  /// The bubble over other apps was tapped: open the assistant and start listening.
  void _onLaunchAction(String action) {
    if (action != 'talk') return;
    final c = AssistantController.instance;
    c.openPanel();
    if (!c.voiceActive) c.startVoice();
  }

  void _go(int i) {
    if (i == _tab) return;
    HapticFeedback.selectionClick();
    setState(() => _tab = i);
    AssistantController.instance.setPage(_names[i]);
    // Refresh on arrival: Ichaka may have changed things from another page.
    if (!_visited.contains(i)) return;
    switch (i) {
      case 1:
        _moveKey.currentState?.load();
      case 2:
        _mealsKey.currentState?.load();
      case 3:
        _inboxKey.currentState?.load();
      case 4:
        _goalsKey.currentState?.load();
      case 5:
        _codingKey.currentState?.load();
    }
  }

  @override
  Widget build(BuildContext context) {
    // Tabs are built the first time they're opened, then kept (fewer reads on app open).
    _visited.add(_tab);
    Widget page(int i, Widget Function() build) => _visited.contains(i) ? build() : const SizedBox.shrink();
    final pages = [
      page(0, () => TodayScreen(openInbox: () => _go(3))),
      page(1, () => MoveScreen(key: _moveKey)),
      page(2, () => MealsScreen(key: _mealsKey)),
      page(3, () => InboxScreen(key: _inboxKey)),
      page(4, () => GoalsScreen(key: _goalsKey)),
      page(5, () => CodingScreen(key: _codingKey)),
    ];
    return AnnotatedRegion<SystemUiOverlayStyle>(
      value: SystemUiOverlayStyle.dark.copyWith(statusBarColor: Colors.transparent, systemNavigationBarColor: Palette.page),
      child: Scaffold(
        body: IndexedStack(index: _tab, children: pages),
        bottomNavigationBar: SafeArea(
          top: false,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(Space.page, 6, Space.page, 10),
            child: Row(
              children: [
                for (var i = 0; i < _names.length; i++)
                  Expanded(
                    child: Pressable(
                      onTap: () => _go(i),
                      semanticLabel: _names[i],
                      selected: i == _tab,
                      child: Container(
                        height: 52,
                        margin: const EdgeInsets.symmetric(horizontal: 3),
                        decoration: BoxDecoration(
                          color: i == _tab ? Palette.text : Colors.transparent,
                          borderRadius: BorderRadius.circular(Radii.pill),
                        ),
                        child: Icon(_icons[i], size: 22, color: i == _tab ? Palette.page : Palette.secondary),
                      ),
                    ),
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
