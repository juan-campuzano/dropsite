import 'package:flutter/widgets.dart';

void main() {
  runApp(const DropsiteApp());
}

/// Root widget of the dropsite mobile app (placeholder).
///
/// Uses only the widgets library for now; the design system for the app is
/// still to be decided.
class DropsiteApp extends StatelessWidget {
  const DropsiteApp({super.key});

  @override
  Widget build(BuildContext context) {
    return const Directionality(
      textDirection: TextDirection.ltr,
      child: Center(child: Text('dropsite: coming soon')),
    );
  }
}
