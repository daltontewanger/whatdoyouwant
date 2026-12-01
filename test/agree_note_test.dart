import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:whatdoyouwant/models/user.dart';
import 'package:whatdoyouwant/screens/account_screen.dart';
import 'package:whatdoyouwant/screens/create_account_screen.dart';
import 'package:whatdoyouwant/screens/help_links.dart';
import 'package:whatdoyouwant/screens/join_screen.dart';
import 'package:whatdoyouwant/screens/main_shell.dart';
import 'package:whatdoyouwant/services/account_service.dart';
import 'package:whatdoyouwant/services/own_list.dart';
import 'package:whatdoyouwant/services/room_backend.dart';

import 'support/fakes.dart';

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  late FakeRoomBackend backend;

  Future<void> show(WidgetTester tester, Widget home) async {
    tester.view.physicalSize = const Size(800, 2400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    backend = FakeRoomBackend();
    await tester.pumpWidget(
      RoomBackendScope(
        backend: backend,
        accounts: AccountService(ShellAuth()),
        ownList: MemoryOwnList(),
        child: MaterialApp(home: home),
      ),
    );
    await tester.pump(const Duration(seconds: 1));
  }

  String agreeText(WidgetTester tester) {
    final note = find.byType(AgreeNote);
    expect(note, findsOneWidget);
    return tester
        .widget<Text>(find.descendant(of: note, matching: find.byType(Text)))
        .textSpan!
        .toPlainText();
  }

  testWidgets('home shows the line at the bottom, under the other ways in', (
    tester,
  ) async {
    await show(tester, const MainShell());
    expect(
      agreeText(tester),
      'By continuing you agree to our Terms of use and '
      'Privacy Policy.',
    );
    final note = tester.getTopLeft(find.byType(AgreeNote)).dy;
    expect(note, greaterThan(tester.getTopLeft(find.text('Join Room')).dy));
    expect(
      note,
      greaterThan(tester.getTopLeft(find.text("We'll Decide What We Want")).dy),
      reason: 'it stays out of the way of the buttons',
    );
  });

  testWidgets('join, sign in and create account each say what you agree by', (
    tester,
  ) async {
    await show(
      tester,
      JoinRoomScreen(currentUser: AppUser(id: 'guest', name: 'Guest')),
    );
    expect(agreeText(tester), startsWith('By joining you agree'));

    await show(tester, AccountScreen(accounts: AccountService(ShellAuth())));
    expect(agreeText(tester), startsWith('By continuing you agree'));
    expect(find.text('New here?'), findsNothing);
    expect(find.widgetWithText(OutlinedButton, 'Create an account'), findsOne);

    await show(
      tester,
      CreateAccountScreen(accounts: AccountService(ShellAuth())),
    );
    expect(agreeText(tester), startsWith('By creating an account you agree'));
  });

  testWidgets('the links open the terms and the privacy policy', (
    tester,
  ) async {
    await show(
      tester,
      JoinRoomScreen(currentUser: AppUser(id: 'guest', name: 'Guest')),
    );
    await tester.tapOnText(find.textRange.ofSubstring('Terms of use'));
    await tester.pump();
    await tester.tapOnText(find.textRange.ofSubstring('Privacy Policy'));
    await tester.pump();
    expect(backend.pagesOpened, ['/terms', '/privacy']);
  });
}
