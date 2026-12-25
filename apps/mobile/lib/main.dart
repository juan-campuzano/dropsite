import 'package:flutter/material.dart';

void main() {
  runApp(const DropsiteApp());
}

/// Root widget of the dropsite mobile app (placeholder).
class DropsiteApp extends StatelessWidget {
  const DropsiteApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'dropsite',
      theme: ThemeData(colorSchemeSeed: Colors.indigo, useMaterial3: true),
      home: const Scaffold(
        body: Center(child: Text('dropsite: coming soon')),
      ),
    );
  }
}
