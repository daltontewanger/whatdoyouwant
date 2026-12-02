import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

/// The app's typeface, bundled in pubspec.yaml.
const String appFont = 'Baloo2';

/// Lists Baloo 2's licence on the app's licences page.
void useBundledFonts() {
  LicenseRegistry.addLicense(() async* {
    final license = await rootBundle.loadString('assets/fonts/OFL.txt');
    yield LicenseEntryWithLineBreaks(['Baloo 2'], license);
  });
}

// The logo's green. White text on it is too faint to read comfortably, so it
// stays on accents and tints.
final Color brandGreen = Color(0xFF65B292); // #65b292
// A darker green for text, buttons and bars: white on it, and it on white,
// meet the WCAG AA contrast ratio for normal text.
final Color primaryGreen = Color(0xFF2F7A5C); // #2f7a5c
final Color lightBackground = Color(0xFFFAFAFA);

/// Secondary text: a green-grey with about 7:1 contrast on white, where
/// 54% black barely reaches 4.5:1 and falls short on the mint tints.
const Color inkSoft = Color(0xFF4A5A52);

// The pale green behind the main screens. Solid rather than see-through, so
// the page underneath never shows through while a new one slides in.
final Color screenBackground = Color.alphaBlend(
  primaryGreen.withValues(alpha: 0.10),
  Colors.white,
);

final ThemeData appTheme = ThemeData(
  brightness: Brightness.light,
  fontFamily: appFont,
  primaryColor: primaryGreen,
  colorScheme: ColorScheme.fromSeed(
    seedColor: brandGreen,
    primary: primaryGreen,
    secondary: brandGreen,
    surface: Colors.white,
    onPrimary: Colors.white,
    onSurface: Color(0xFF222222),
  ),
  scaffoldBackgroundColor: Colors.white,
  appBarTheme: AppBarTheme(
    backgroundColor: primaryGreen,
    foregroundColor: Colors.white,
    elevation: 1,
    titleTextStyle: TextStyle(
      fontFamily: appFont,
      fontWeight: FontWeight.w800,
      fontSize: 22,
      color: Colors.white,
    ),
  ),
  textTheme: TextTheme(
    bodyLarge: TextStyle(fontFamily: appFont, color: Color(0xFF222222)),
    bodyMedium: TextStyle(fontFamily: appFont, color: Color(0xFF222222)),
    headlineMedium: TextStyle(
      fontFamily: appFont,
      color: primaryGreen,
      fontWeight: FontWeight.bold,
      fontSize: 24,
    ),
    titleLarge: TextStyle(
      fontFamily: appFont,
      color: primaryGreen,
      fontWeight: FontWeight.bold,
      fontSize: 20,
    ),
  ),
  elevatedButtonTheme: ElevatedButtonThemeData(
    style: ElevatedButton.styleFrom(
      backgroundColor: primaryGreen,
      foregroundColor: Colors.white,
      textStyle: TextStyle(fontFamily: appFont, fontWeight: FontWeight.w600),
      padding: EdgeInsets.symmetric(vertical: 14, horizontal: 32),
      shape: StadiumBorder(),
      elevation: 2,
      shadowColor: Colors.black12,
    ),
  ),
  textButtonTheme: TextButtonThemeData(
    style: TextButton.styleFrom(
      foregroundColor: primaryGreen,
      textStyle: TextStyle(
        fontFamily: appFont,
        decoration: TextDecoration.underline,
      ),
    ),
  ),
  cardTheme: CardThemeData(
    color: lightBackground,
    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(24)),
    elevation: 3,
    margin: EdgeInsets.symmetric(vertical: 10, horizontal: 8),
    shadowColor: Colors.black.withValues(alpha: 0.08),
  ),
  inputDecorationTheme: InputDecorationTheme(
    filled: true,
    fillColor: Colors.white,
    border: OutlineInputBorder(borderRadius: BorderRadius.circular(12)),
    focusedBorder: OutlineInputBorder(
      borderRadius: BorderRadius.circular(12),
      borderSide: BorderSide(color: primaryGreen, width: 2),
    ),
    labelStyle: TextStyle(fontFamily: appFont, color: primaryGreen),
    floatingLabelStyle: TextStyle(fontFamily: appFont, color: primaryGreen),
  ),
);
