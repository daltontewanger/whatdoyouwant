import 'package:flutter/material.dart';

/// Two buttons side by side, each half the width, or stacked full width when
/// either label would no longer fit on one line, as with bigger text. A
/// wrapped label turns a pill button into a lumpy blob.
class ButtonPair extends StatelessWidget {
  const ButtonPair({
    super.key,
    required this.first,
    required this.second,
    required this.labels,
    this.labelStyle,
    this.sidePadding = 32,
    this.gap = 12,
  });

  final Widget first;
  final Widget second;

  /// The buttons' labels, measured to see whether they fit, in [labelStyle]
  /// or else the theme's button text at 16.
  final List<String> labels;
  final TextStyle? labelStyle;

  /// The buttons' padding either side of the label.
  final double sidePadding;
  final double gap;

  @override
  Widget build(BuildContext context) {
    final scaler = MediaQuery.textScalerOf(context);
    final direction = Directionality.of(context);
    final style =
        labelStyle ??
        (Theme.of(context).elevatedButtonTheme.style?.textStyle?.resolve({}) ??
                const TextStyle())
            .copyWith(fontSize: 16);
    return LayoutBuilder(
      builder: (context, constraints) {
        final each = (constraints.maxWidth - gap) / 2 - 2 * sidePadding - 4;
        final fits = labels.every((label) {
          final painter = TextPainter(
            text: TextSpan(text: label, style: style),
            textScaler: scaler,
            textDirection: direction,
            maxLines: 1,
          )..layout();
          final width = painter.width;
          painter.dispose();
          return width <= each;
        });
        if (fits) {
          return Row(
            children: [
              Expanded(child: first),
              SizedBox(width: gap),
              Expanded(child: second),
            ],
          );
        }
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [first, SizedBox(height: gap), second],
        );
      },
    );
  }
}
