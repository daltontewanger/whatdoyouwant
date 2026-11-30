import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_card_swiper/flutter_card_swiper.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:google_fonts/google_fonts.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:whatdoyouwant/models/user.dart';
import 'package:whatdoyouwant/screens/button_pair.dart';
import 'package:whatdoyouwant/screens/main_shell.dart';
import 'package:whatdoyouwant/screens/swipe_screen.dart';
import 'package:whatdoyouwant/services/accessibility.dart';
import 'package:whatdoyouwant/services/account_service.dart';
import 'package:whatdoyouwant/services/room_backend.dart';
import 'package:whatdoyouwant/themes/main_theme.dart';

import 'support/fakes.dart';

/// Bigger text from the app's own setting still leaves every control
/// reachable on a small phone, and normal text looks as it always has.
void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    // The bundled fonts, never a download.
    GoogleFonts.config.allowRuntimeFetching = false;
  });

  Widget withTextSize(double size, Widget home) {
    final settings = AccessibilitySettings()..textSize = size;
    return RoomBackendScope(
      backend: FakeRoomBackend(),
      accounts: AccountService(ShellAuth()),
      accessibility: settings,
      child: MaterialApp(
        theme: appTheme,
        builder:
            (context, child) => AppTextSize(settings: settings, child: child!),
        home: home,
      ),
    );
  }

  Widget swiping() => SwipeScreen(
    roomCode: 'ROOM-ID',
    currentUser: AppUser(id: 'guest', name: 'Guest'),
    radius: 1,
    maxOptions: deck.length,
    restaurants: deck,
  );

  void phone(WidgetTester tester, Size size) {
    tester.view.physicalSize = size;
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
  }

  group('big titles grow less than body text', () {
    test('body text grows by the full amount', () {
      const scaler = GentleTextScaler(TextScaler.noScaling, 2);
      expect(scaler.scale(14), 28);
      expect(scaler.scale(16), 32);
    });

    test('a big title grows by less', () {
      const scaler = GentleTextScaler(TextScaler.noScaling, 2);
      expect(scaler.scale(34), closeTo(34 * 1.4, 0.001));
      expect(scaler.scale(48), closeTo(48 * 1.4, 0.001));
      expect(scaler.scale(25), greaterThan(25 * 1.4));
      expect(scaler.scale(25), lessThan(50));
    });

    test('normal text is left alone', () {
      const scaler = GentleTextScaler(TextScaler.noScaling, 1);
      for (final size in [10.0, 16.0, 34.0]) {
        expect(scaler.scale(size), size);
      }
    });

    test("a device that already eases big text keeps its own curve", () {
      final scaler = GentleTextScaler(_Eased(), 1.5);
      expect(scaler.scale(14), 14 * 2 * 1.5);
      expect(scaler.scale(34), closeTo(34 * 1.5 * (1 + 0.5 * 0.4), 0.001));
    });
  });

  group('two buttons in a row', () {
    Widget pair(double textScale) => MaterialApp(
      home: MediaQuery(
        data: MediaQueryData(textScaler: TextScaler.linear(textScale)),
        child: Center(
          child: SizedBox(
            width: 380,
            child: ButtonPair(
              labels: const ['Go', 'Stop'],
              first: ElevatedButton(onPressed: () {}, child: const Text('Go')),
              second: ElevatedButton(
                onPressed: () {},
                child: const Text('Stop'),
              ),
            ),
          ),
        ),
      ),
    );

    testWidgets('sit side by side while their labels fit', (tester) async {
      await tester.pumpWidget(pair(1));
      expect(
        tester.getCenter(find.text('Go')).dy,
        tester.getCenter(find.text('Stop')).dy,
      );
    });

    testWidgets('stack once a label would wrap', (tester) async {
      await tester.pumpWidget(pair(4));
      expect(
        tester.getCenter(find.text('Stop')).dy,
        greaterThan(tester.getCenter(find.text('Go')).dy),
      );
      expect(tester.takeException(), isNull);
    });
  });

  for (final size in [1.0, 1.5, 1.75]) {
    final percent = (size * 100).round();
    testWidgets('at $percent% the vote buttons and timer fit a small phone', (
      tester,
    ) async {
      phone(tester, const Size(375, 667));
      // Measured in the app's own font: the test font's square letters are
      // far wider.
      await tester.runAsync(_loadAppFont);
      await tester.pumpWidget(withTextSize(size, swiping()));
      await tester.pump();
      for (final finder in [
        find.byTooltip('Vote Yes'),
        find.byTooltip('Vote No'),
        find.byType(LinearProgressIndicator),
      ]) {
        expect(tester.getRect(finder).bottom, lessThanOrEqualTo(667));
      }
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('at $percent% the menu reaches its last choice', (
      tester,
    ) async {
      phone(tester, const Size(375, 667));
      await tester.pumpWidget(withTextSize(size, const MainShell()));
      await tester.pump();
      await tester.tap(find.byTooltip("You've been found wanting"));
      await tester.pumpAndSettle();
      final last = find.text('Questions & answers');
      await tester.scrollUntilVisible(
        last,
        100,
        scrollable: find.byType(Scrollable).last,
      );
      await tester.tap(last);
      await tester.pumpAndSettle();
      expect(find.byType(BottomSheet), findsNothing);
    });
  }

  testWidgets('a regular phone at normal size keeps the usual card', (
    tester,
  ) async {
    phone(tester, const Size(390, 844));
    await tester.pumpWidget(withTextSize(1, swiping()));
    await tester.pump();
    final title = tester.widget<Text>(find.text('Decide what you want'));
    expect(title.style!.fontSize, 34);
    expect(tester.getSize(find.byType(CardSwiper)).height, 380);
    await tester.pumpWidget(const SizedBox());
  });
}

Future<void> _loadAppFont() async {
  const files = {
    'Baloo2_regular': 'Baloo2-Regular.ttf',
    'Baloo2_500': 'Baloo2-Medium.ttf',
    'Baloo2_600': 'Baloo2-SemiBold.ttf',
    'Baloo2_700': 'Baloo2-Bold.ttf',
    'Baloo2_800': 'Baloo2-ExtraBold.ttf',
  };
  for (final MapEntry(key: family, value: file) in files.entries) {
    await (FontLoader(family)
      ..addFont(rootBundle.load('assets/google_fonts/$file'))).load();
  }
}

/// Like newer Android: big text grows by less than small text.
class _Eased extends TextScaler {
  @override
  double scale(double fontSize) => fontSize * (fontSize < 20 ? 2 : 1.5);

  @override
  // ignore: deprecated_member_use
  double get textScaleFactor => 2;

  @override
  bool operator ==(Object other) => identical(this, other);

  @override
  int get hashCode => 0;
}
