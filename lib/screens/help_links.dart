import 'package:flutter/foundation.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

import '../services/room_backend.dart';
import 'faq_screen.dart';
import 'privacy_choices_screen.dart';

/// The public site's help and legal pages as a list. Installed apps can only
/// reach them through here; on the web the site's home is listed too.
class HelpList extends StatelessWidget {
  const HelpList({super.key});

  static const pages = [
    (Icons.support_agent, 'Support', '/support'),
    (Icons.privacy_tip_outlined, 'Privacy policy', '/privacy'),
    (Icons.description_outlined, 'Terms of use', '/terms'),
    (Icons.cookie_outlined, 'Cookie policy', '/cookies'),
    (Icons.accessibility_new, 'Accessibility', '/accessibility'),
  ];

  @override
  Widget build(BuildContext context) {
    final scope = RoomBackendScope.maybeOf(context);
    if (scope == null) return const SizedBox.shrink();
    final counts = scope.usageCounts;
    final color = Theme.of(context).colorScheme.primary;
    Widget row(IconData icon, String label, VoidCallback onTap) => ListTile(
      leading: Icon(icon, color: color),
      title: Text(label),
      trailing: const Icon(Icons.chevron_right),
      onTap: onTap,
    );
    return Card(
      margin: EdgeInsets.zero,
      clipBehavior: Clip.antiAlias,
      child: Column(
        children: [
          row(
            Icons.help_outline,
            'Questions & answers',
            () => Navigator.push(
              context,
              MaterialPageRoute<void>(builder: (_) => const FaqScreen()),
            ),
          ),
          if (kIsWeb)
            row(
              Icons.language,
              'Website home',
              () => openSitePage(context, '/', leaveApp: true),
            ),
          for (final (icon, label, path) in pages) ...[
            row(icon, label, () => openSitePage(context, path)),
            if (path == '/privacy' && counts != null)
              row(
                Icons.tune,
                'Privacy choices',
                () => Navigator.push(
                  context,
                  MaterialPageRoute<void>(
                    builder: (_) => PrivacyChoicesScreen(counts: counts),
                  ),
                ),
              ),
          ],
        ],
      ),
    );
  }
}

/// Opens a page of the public site. On the web, help pages open in a new tab
/// so a room in progress stays open; [leaveApp] replaces the app instead.
Future<void> openSitePage(
  BuildContext context,
  String path, {
  bool leaveApp = false,
}) async {
  final messenger = ScaffoldMessenger.of(context);
  final url = RoomBackendScope.of(context).backend.sitePage(path);
  var opened = false;
  try {
    opened = await launchUrl(
      url,
      mode: LaunchMode.externalApplication,
      webOnlyWindowName: leaveApp ? '_self' : '_blank',
    );
  } catch (_) {}
  if (!opened) {
    messenger.showSnackBar(
      const SnackBar(content: Text('Could not open that page.')),
    );
  }
}

/// "By continuing you agree to our Terms of use and Privacy Policy", with
/// both as links, under the buttons that start a room, join one or make an
/// account. HERE asks that people agree to the terms before they see its
/// place details.
class AgreeNote extends StatefulWidget {
  const AgreeNote({super.key, this.action = 'continuing'});

  /// What the person is doing, as in "By joining you agree…".
  final String action;

  @override
  State<AgreeNote> createState() => _AgreeNoteState();
}

class _AgreeNoteState extends State<AgreeNote> {
  late final _terms =
      TapGestureRecognizer()..onTap = () => openSitePage(context, '/terms');
  late final _privacy =
      TapGestureRecognizer()..onTap = () => openSitePage(context, '/privacy');

  @override
  void dispose() {
    _terms.dispose();
    _privacy.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final style = theme.textTheme.bodySmall!.copyWith(
      color: theme.colorScheme.onSurface.withValues(alpha: 0.7),
    );
    final link = style.copyWith(
      color: theme.colorScheme.primary,
      decoration: TextDecoration.underline,
      decorationColor: theme.colorScheme.primary,
    );
    return Text.rich(
      TextSpan(
        style: style,
        children: [
          // Non-breaking spaces keep each link on one line.
          TextSpan(text: 'By ${widget.action} you agree to our '),
          TextSpan(text: 'Terms of use', style: link, recognizer: _terms),
          const TextSpan(text: ' and '),
          TextSpan(text: 'Privacy Policy', style: link, recognizer: _privacy),
          const TextSpan(text: '.'),
        ],
      ),
      textAlign: TextAlign.center,
    );
  }
}
