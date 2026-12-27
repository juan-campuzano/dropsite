import 'package:flutter/foundation.dart';
import 'package:material_ui/material_ui.dart';

import 'src/app.dart';
import 'src/services.dart';

void main() {
  runApp(DropsiteApp(services: Services.device(release: kReleaseMode)));
}
