import 'package:shared_preferences/shared_preferences.dart';

/// The Coding endpoint is the only Coding value stored on the phone. Cookies and CSRF tokens stay in memory.
class CodingSettings {
  static const key = 'coding.endpoint';
  static const defaultEndpoint = 'https://dev-workstation.tail2a63a8.ts.net';

  static Future<Uri> load() async {
    final saved = (await SharedPreferences.getInstance()).getString(key);
    if (saved != null) {
      final u = parseEndpoint(saved);
      if (u.error == null) return u.uri!;
    }
    return Uri.parse(defaultEndpoint);
  }

  static Future<void> save(Uri endpoint) async {
    final p = await SharedPreferences.getInstance();
    if (endpoint.toString() == defaultEndpoint) {
      await p.remove(key);
    } else {
      await p.setString(key, endpoint.toString());
    }
  }

  /// Checks what the user typed. HTTPS is required (Tailscale Serve provides it). Plain HTTP is allowed only for
  /// localhost/emulator testing and for a Tailscale IP (100.64.0.0/10), where WireGuard already encrypts the
  /// traffic (the coordinator's fallback before Serve is enabled). Paths, queries and credentials are rejected.
  static ({Uri? uri, String? error}) parseEndpoint(String input) {
    var t = input.trim();
    if (t.isEmpty) return (uri: null, error: 'Enter the address.');
    if (!t.contains('://')) t = 'https://$t';
    final u = Uri.tryParse(t);
    if (u == null || u.host.isEmpty) return (uri: null, error: 'That isn\'t a web address.');
    if (u.userInfo.isNotEmpty) return (uri: null, error: 'Don\'t put a username or password in the address.');
    final local = u.host == 'localhost' || u.host == '127.0.0.1' || u.host == '10.0.2.2' || isTailnetIp(u.host);
    if (u.scheme != 'https' && !(u.scheme == 'http' && local)) return (uri: null, error: 'Use an https:// address.');
    if ((u.path.isNotEmpty && u.path != '/') || u.hasQuery || u.hasFragment) {
      return (uri: null, error: 'Use just the host, e.g. https://machine.tailnet.ts.net');
    }
    return (uri: Uri(scheme: u.scheme, host: u.host, port: u.hasPort ? u.port : null), error: null);
  }

  /// Tailscale's IPv4 range, 100.64.0.0/10.
  static bool isTailnetIp(String host) {
    final p = host.split('.');
    if (p.length != 4) return false;
    final n = p.map(int.tryParse).toList();
    if (n.any((x) => x == null || x < 0 || x > 255)) return false;
    return n[0] == 100 && n[1]! >= 64 && n[1]! <= 127;
  }
}
