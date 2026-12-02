import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/material.dart';
import '../services/account_service.dart';
import '../services/room_backend.dart';
import 'accessibility_screen.dart';
import 'create_account_screen.dart';
import 'forgot_password_screen.dart';
import 'help_links.dart';
import 'live_searches_row.dart';
import 'main_shell.dart';
import 'my_places_screen.dart';
import 'place_marks.dart';
import 'room_roster.dart';
import '../themes/main_theme.dart';

/// Turns Auth errors into guidance. Projects with email enumeration protection
/// report an unknown email and a wrong password the same way, so the specific
/// messages only appear where Auth itself distinguishes them.
String accountErrorMessage(FirebaseAuthException error) {
  const googleCancelled = 'Google sign-in was cancelled.';
  const wrongDetails =
      'Email or password is incorrect. Check them, or create an account if you are new.';
  const messages = {
    'user-not-found':
        'No account uses that email. If you are new, create an account below.',
    'wrong-password':
        'That password is incorrect. Try again or use Forgot password.',
    'invalid-credential': wrongDetails,
    'INVALID_LOGIN_CREDENTIALS': wrongDetails,
    'missing-password': 'Enter your password.',
    'email-already-in-use':
        'An account already uses this email. Sign in instead; your guest session is unchanged.',
    'credential-already-in-use':
        'This credential belongs to another account. Your guest session is unchanged.',
    'weak-password': 'That password is too weak. Use at least 12 characters.',
    'password-does-not-meet-requirements':
        'That password is too weak. Use at least 12 characters.',
    'expired-action-code': 'This link has expired. Ask for a new one.',
    'invalid-action-code':
        'This link has already been used or is incomplete. Ask for a new one.',
    'invalid-email': 'Enter a valid email address.',
    'user-disabled': 'This account has been disabled.',
    'too-many-requests': 'Too many attempts. Please wait and try again.',
    'network-request-failed': 'Connection failed. Please try again.',
    'requires-recent-login': 'Please sign in again, then retry.',
    'popup-closed-by-user': googleCancelled,
    'cancelled-popup-request': googleCancelled,
    'web-context-canceled': googleCancelled,
    'canceled': googleCancelled,
    'unauthorized-domain':
        'This site is not authorized for Google sign-in in this environment.',
    'operation-not-allowed':
        'This sign-in method is not enabled for this environment.',
  };
  return messages[error.code] ??
      'The account operation failed. Check your details and try again.';
}

class AccountScreen extends StatefulWidget {
  final AccountService accounts;
  const AccountScreen({super.key, required this.accounts});

  @override
  State<AccountScreen> createState() => _AccountScreenState();
}

class _AccountScreenState extends State<AccountScreen> {
  AccountService get accounts => widget.accounts;
  bool get local => accounts.usesEmulator;

  // Test builds say where their accounts live; the live app says nothing.
  String? get testNotice =>
      local
          ? 'Local test accounts (Auth emulator) and fictional restaurants only.'
          : accounts.usesStaging
          ? 'Staging test accounts, separate from the live app.'
          : null;
  final email = TextEditingController();
  final password = TextEditingController();
  bool busy = false;
  bool showPassword = false;
  String message = '';

  @override
  void dispose() {
    email.dispose();
    password.dispose();
    super.dispose();
  }

  static const leaveRoomWarning =
      "The room you're in won't move to that account. Your We'll Decide What We Want list, favorites and never list will.";

  /// A guest only loses something by switching accounts while in a room; there
  /// is no room history to lose otherwise.
  Future<bool> guestInRoom() async =>
      await RoomBackendScope.maybeOf(context)?.activeRooms?.load() != null;

  Future<bool> confirm(
    String title,
    String explanation, {
    String action = 'Continue',
  }) async =>
      await showDialog<bool>(
        context: context,
        builder:
            (context) => AlertDialog(
              title: Text(title),
              content: Text(explanation),
              actions: [
                TextButton(
                  onPressed: () => Navigator.pop(context, false),
                  child: const Text('Cancel'),
                ),
                TextButton(
                  onPressed: () => Navigator.pop(context, true),
                  child: Text(action),
                ),
              ],
            ),
      ) ??
      false;

  /// Runs an account action and reports the result; returns whether it worked.
  Future<bool> perform(Future<void> Function() action, String success) async {
    setState(() {
      busy = true;
      message = '';
    });
    try {
      await action();
      if (mounted) setState(() => message = success);
      return true;
    } on FirebaseAuthException catch (error) {
      if (mounted) setState(() => message = accountErrorMessage(error));
    } catch (_) {
      if (mounted) {
        setState(
          () => message = 'The account operation could not be completed.',
        );
      }
    } finally {
      if (mounted) setState(() => busy = false);
    }
    return false;
  }

  Future<void> signIn(User? user) async {
    if (email.text.trim().isEmpty || password.text.isEmpty) {
      setState(() => message = 'Enter your email and password.');
      return;
    }
    if (user?.isAnonymous == true &&
        await guestInRoom() &&
        !await confirm('Sign in to an existing account?', leaveRoomWarning)) {
      return;
    }
    if (!mounted) return;
    final signedIn = await perform(
      () => accounts.signIn(email.text, password.text),
      'Signed in.',
    );
    if (signedIn) {
      password.clear();
      returnIfReady();
    }
  }

  /// Goes back once the account can host. Unverified accounts stay to finish
  /// verifying.
  void returnIfReady() {
    final user = accounts.auth.currentUser;
    if (!mounted ||
        user == null ||
        user.isAnonymous ||
        !user.emailVerified ||
        !Navigator.canPop(context)) {
      return;
    }
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text('Signed in as ${user.email ?? 'your account'}.')),
    );
    Navigator.pop(context);
  }

  Future<void> continueWithGoogle() async {
    setState(() {
      busy = true;
      message = '';
    });
    try {
      await accounts.continueWithGoogle();
      if (mounted) {
        final scope = RoomBackendScope.maybeOf(context);
        if (scope != null) await scope.usageCounts?.signedUp(scope.backend);
      }
      if (mounted) setState(() => message = 'Signed in with Google.');
      returnIfReady();
    } on FirebaseAuthException catch (error) {
      if (!mounted) return;
      setState(() => busy = false);
      if (error.code != 'credential-already-in-use') {
        setState(() => message = accountErrorMessage(error));
        return;
      }
      // That Google account already exists; switching is allowed but never
      // merges the accounts. Asking only matters when a room would be left.
      if (!await guestInRoom() ||
          await confirm(
            'Switch to your existing Google account?',
            'This Google account already has an account here. $leaveRoomWarning',
            action: 'Switch',
          )) {
        if (!mounted) return;
        if (await perform(
          () => accounts.signInWithGoogle(credential: error.credential),
          'Signed in with Google.',
        )) {
          returnIfReady();
        }
      } else if (mounted) {
        setState(() => message = 'Your guest session is unchanged.');
      }
    } catch (_) {
      if (mounted) {
        setState(
          () => message = 'The account operation could not be completed.',
        );
      }
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  Future<void> createAccount() async {
    final created = await Navigator.push<bool>(
      context,
      MaterialPageRoute(
        builder: (_) => CreateAccountScreen(accounts: accounts),
      ),
    );
    if (created == true && mounted) {
      setState(
        () =>
            message =
                local
                    ? 'Account created. Open the Auth emulator verification link, then press I have verified my email.'
                    : 'Account created. We sent you a verification email; open the link in it, then press I have verified my email.',
      );
    }
  }

  Future<void> deleteAccount(User user) async {
    // Null when cancelled; an empty string for accounts without a password.
    final entered = await showDialog<String>(
      context: context,
      builder:
          (_) =>
              _DeletePrompt(needsPassword: AccountService.usesPassword(user)),
    );
    if (entered == null || !mounted) return;
    if (!await perform(() => accounts.deleteAccount(entered), '') || !mounted) {
      return;
    }
    await showDialog<void>(
      context: context,
      builder:
          (context) => AlertDialog(
            title: const Text('Account deleted'),
            content: const Text(deletedNotice),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(context),
                child: const Text('OK'),
              ),
            ],
          ),
    );
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('Account')),
    body: StreamBuilder<User?>(
      stream: accounts.auth.userChanges(),
      initialData: accounts.auth.currentUser,
      builder: (context, snapshot) {
        final user = snapshot.data;
        final registered = user != null && !user.isAnonymous;
        final nicknames =
            registered &&
            user.emailVerified &&
            RoomBackendScope.maybeOf(context) != null;
        return Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 520),
            child: AutofillGroup(
              child: ListView(
                // Shown as a tab, the last rows scroll clear of the bar.
                padding: EdgeInsets.fromLTRB(
                  24,
                  24,
                  24,
                  24 + FloatingBarInset.of(context),
                ),
                children: [
                  if (testNotice case final notice?) ...[
                    Text(notice, style: Theme.of(context).textTheme.bodySmall),
                    const SizedBox(height: 16),
                  ],
                  if (registered)
                    ..._signedIn(context, user)
                  else
                    ..._signedOut(context, user),
                  if (busy) ...[
                    const SizedBox(height: 16),
                    const LinearProgressIndicator(),
                  ],
                  if (message.isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.only(top: 16),
                      child: Text(message, textAlign: TextAlign.center),
                    ),
                  if (nicknames) ...[
                    const SizedBox(height: 32),
                    const NicknameTile(),
                  ],
                  if (RoomBackendScope.maybeOf(context)?.myPlaces != null) ...[
                    SizedBox(
                      height: registered && user.emailVerified ? 12 : 32,
                    ),
                    Card(
                      margin: EdgeInsets.zero,
                      clipBehavior: Clip.antiAlias,
                      child: ListTile(
                        leading: const FavoriteIcon(),
                        title: const Text('Your lists'),
                        subtitle: const Text(
                          'I know what I want · Never what I want',
                        ),
                        trailing: const Icon(Icons.chevron_right),
                        onTap:
                            () => Navigator.push(
                              context,
                              MaterialPageRoute<void>(
                                builder: (_) => const MyPlacesScreen(),
                              ),
                            ),
                      ),
                    ),
                  ],
                  if (RoomBackendScope.maybeOf(context)?.accessibility
                      case final settings?) ...[
                    const SizedBox(height: 12),
                    Card(
                      margin: EdgeInsets.zero,
                      clipBehavior: Clip.antiAlias,
                      child: ListTile(
                        leading: const Icon(Icons.accessibility_new),
                        title: const Text('Accessibility features'),
                        subtitle: Text(
                          settings.web
                              ? 'Text size · Vote timer · Screen reader'
                              : 'Text size · Vote timer',
                        ),
                        trailing: const Icon(Icons.chevron_right),
                        onTap:
                            () => Navigator.push(
                              context,
                              MaterialPageRoute<void>(
                                builder:
                                    (_) =>
                                        AccessibilityScreen(settings: settings),
                              ),
                            ),
                      ),
                    ),
                  ],
                  const SizedBox(height: 32),
                  Padding(
                    padding: const EdgeInsets.only(left: 4, bottom: 8),
                    child: Text(
                      'Help and legal',
                      style: Theme.of(context).textTheme.titleMedium,
                    ),
                  ),
                  const HelpList(),
                  // Rarely needed, so it sits quietly at the very bottom.
                  if (registered) ...[
                    const SizedBox(height: 32),
                    Center(
                      child: TextButton(
                        onPressed: busy ? null : () => deleteAccount(user),
                        style: TextButton.styleFrom(
                          foregroundColor: inkSoft,
                          textStyle: Theme.of(context).textTheme.bodySmall,
                        ),
                        child: const Text('Delete account'),
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ),
        );
      },
    ),
  );

  List<Widget> _signedIn(BuildContext context, User user) {
    final theme = Theme.of(context);
    final google = !AccountService.usesPassword(user);
    return [
      Card(
        child: Padding(
          padding: const EdgeInsets.all(20),
          child: Column(
            children: [
              Icon(
                Icons.account_circle,
                size: 56,
                color: theme.colorScheme.primary,
              ),
              const SizedBox(height: 8),
              const Text('Signed in as'),
              Text(
                user.email ?? user.displayName ?? 'your account',
                textAlign: TextAlign.center,
                style: theme.textTheme.titleMedium,
              ),
              const SizedBox(height: 4),
              Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  // Once verified, a check by the account type is enough.
                  if (user.emailVerified) ...[
                    Tooltip(
                      message: 'Email verified',
                      triggerMode: TooltipTriggerMode.tap,
                      child: Icon(
                        Icons.verified,
                        size: 18,
                        color: theme.colorScheme.primary,
                      ),
                    ),
                    const SizedBox(width: 4),
                  ],
                  Text(
                    google ? 'Google account' : 'Email account',
                    style: theme.textTheme.bodySmall,
                  ),
                ],
              ),
              if (!user.emailVerified) ...[
                const SizedBox(height: 12),
                const Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    Icon(
                      Icons.mark_email_unread_outlined,
                      size: 18,
                      color: Colors.orange,
                    ),
                    SizedBox(width: 8),
                    Text('Email not verified yet'),
                  ],
                ),
              ],
              // Keyed by account, so switching accounts asks afresh.
              if (user.emailVerified &&
                  RoomBackendScope.maybeOf(context) != null)
                LiveSearchesRow(key: ValueKey(user.uid)),
            ],
          ),
        ),
      ),
      if (!user.emailVerified) ...[
        const SizedBox(height: 8),
        const Text(
          'Verify your email to host rooms.',
          textAlign: TextAlign.center,
        ),
        TextButton(
          onPressed:
              busy
                  ? null
                  : () => perform(
                    accounts.sendVerification,
                    local
                        ? 'Verification requested. Open the local Auth emulator verification link.'
                        : 'Verification email sent. Open the link in it, then press I have verified my email.',
                  ),
          child: const Text('Send verification email'),
        ),
        ElevatedButton(
          onPressed:
              busy
                  ? null
                  : () async {
                    if (await perform(
                      accounts.refreshVerification,
                      'Verification status refreshed.',
                    )) {
                      returnIfReady();
                    }
                  },
          child: const Text('I have verified my email'),
        ),
      ],
      const SizedBox(height: 16),
      OutlinedButton(
        onPressed:
            busy
                ? null
                : () => perform(
                  accounts.signOut,
                  'Signed out. You are playing as a guest.',
                ),
        child: const Text('Sign out'),
      ),
    ];
  }

  List<Widget> _signedOut(BuildContext context, User? user) {
    final theme = Theme.of(context);
    return [
      Text(
        'Sign in',
        style: theme.textTheme.headlineSmall,
        textAlign: TextAlign.center,
      ),
      const SizedBox(height: 4),
      Text(
        user == null
            ? 'Sign in or create an account to host rooms.'
            : 'You are playing as a guest. Sign in or create an account to host rooms.',
        textAlign: TextAlign.center,
      ),
      const SizedBox(height: 16),
      TextField(
        controller: email,
        enabled: !busy,
        keyboardType: TextInputType.emailAddress,
        textInputAction: TextInputAction.next,
        autofillHints: const [AutofillHints.email],
        autocorrect: false,
        decoration: const InputDecoration(labelText: 'Email'),
      ),
      const SizedBox(height: 8),
      TextField(
        controller: password,
        enabled: !busy,
        obscureText: !showPassword,
        autocorrect: false,
        enableSuggestions: false,
        textInputAction: TextInputAction.go,
        autofillHints: const [AutofillHints.password],
        onSubmitted: (_) {
          if (!busy) signIn(user);
        },
        decoration: InputDecoration(
          labelText: 'Password',
          suffixIcon: PasswordToggle(
            shown: showPassword,
            onPressed: () => setState(() => showPassword = !showPassword),
          ),
        ),
      ),
      Align(
        alignment: Alignment.centerRight,
        child: TextButton(
          onPressed:
              busy
                  ? null
                  : () => Navigator.push(
                    context,
                    MaterialPageRoute(
                      builder:
                          (_) => ForgotPasswordScreen(
                            accounts: accounts,
                            email: email.text,
                          ),
                    ),
                  ),
          child: const Text('Forgot password?'),
        ),
      ),
      ElevatedButton(
        onPressed: busy ? null : () => signIn(user),
        child: const Text('Sign in'),
      ),
      if (accounts.googleEnabled) ...[
        const SizedBox(height: 16),
        Row(
          children: [
            const Expanded(child: Divider()),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12),
              child: Text('or', style: theme.textTheme.bodySmall),
            ),
            const Expanded(child: Divider()),
          ],
        ),
        const SizedBox(height: 16),
        OutlinedButton(
          onPressed: busy ? null : continueWithGoogle,
          child: const Text('Continue with Google'),
        ),
      ],
      const SizedBox(height: 12),
      const AgreeNote(),
      const SizedBox(height: 20),
      OutlinedButton(
        onPressed: busy ? null : createAccount,
        child: const Text('Create an account'),
      ),
      if (user == null)
        TextButton(
          onPressed:
              busy
                  ? null
                  : () => perform(accounts.guest, 'Guest session started.'),
          child: const Text('Continue as guest'),
        ),
    ];
  }
}

/// What deleting an account removes, said before and after.
const deleteWarning =
    'This permanently deletes your account and everything saved to it: your '
    'lists, favorites and never list, nickname and settings. It also removes '
    'your room memberships and votes, and closes rooms you host. There is no '
    'way to recover it.';
const deletedNotice =
    'Your account and everything saved to it, including your lists, '
    'favorites and never list, nickname and settings, have been permanently '
    'deleted.';

/// The eye button that shows or hides a password field's text.
class PasswordToggle extends StatelessWidget {
  const PasswordToggle({
    super.key,
    required this.shown,
    required this.onPressed,
  });

  final bool shown;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) => IconButton(
    tooltip: shown ? 'Hide password' : 'Show password',
    icon: Icon(shown ? Icons.visibility_off : Icons.visibility),
    onPressed: onPressed,
  );
}

class _DeletePrompt extends StatefulWidget {
  final bool needsPassword;
  const _DeletePrompt({required this.needsPassword});

  @override
  State<_DeletePrompt> createState() => _DeletePromptState();
}

class _DeletePromptState extends State<_DeletePrompt> {
  final password = TextEditingController();
  bool showPassword = false;

  @override
  void dispose() {
    password.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: const Text('Delete this account?'),
    content: Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const Text(deleteWarning),
        const SizedBox(height: 12),
        Text(
          widget.needsPassword
              ? 'Enter your password to confirm.'
              : 'Google will ask you to sign in again to confirm.',
        ),
        if (widget.needsPassword) ...[
          const SizedBox(height: 8),
          TextField(
            controller: password,
            obscureText: !showPassword,
            autocorrect: false,
            enableSuggestions: false,
            decoration: InputDecoration(
              labelText: 'Password',
              suffixIcon: PasswordToggle(
                shown: showPassword,
                onPressed: () => setState(() => showPassword = !showPassword),
              ),
            ),
          ),
        ],
      ],
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: const Text('Cancel'),
      ),
      TextButton(
        onPressed: () => Navigator.pop(context, password.text),
        style: TextButton.styleFrom(foregroundColor: Colors.red[800]),
        child: const Text('Delete account'),
      ),
    ],
  );
}
