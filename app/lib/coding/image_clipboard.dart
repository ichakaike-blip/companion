import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'models.dart';

/// Reads an Android clipboard image only in response to a user paste action.
class ImageClipboard {
  static const channel = MethodChannel('companion/device');
  static Future<OutgoingFile?> read() async {
    try {
      final value = await channel.invokeMapMethod<String, dynamic>('clipboardImage');
      if (value == null) return null;
      final bytes = value['bytes'];
      if (bytes is! Uint8List || bytes.isEmpty) return null;
      if (bytes.length > 10 * 1024 * 1024) throw const FormatException('Clipboard image is over 10 MB.');
      return OutgoingFile(value['name'] as String? ?? 'pasted-image.png', value['mime'] as String? ?? 'image/png', bytes);
    } on MissingPluginException {
      return null;
    }
  }

  static ContentInsertionConfiguration insertion({required void Function(OutgoingFile) onImage, required void Function(String) onError}) => ContentInsertionConfiguration(
    allowedMimeTypes: const ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    onContentInserted: (content) async {
      try {
        var bytes = content.data;
        if (bytes == null || bytes.isEmpty) {
          final value = await channel.invokeMapMethod<String, dynamic>('readImageUri', {'uri': content.uri});
          bytes = value?['bytes'] as Uint8List?;
        }
        if (bytes == null || bytes.isEmpty) {
          onError('Could not paste that image. Try attaching it from Photos.');
          return;
        }
        if (bytes.length > 10 * 1024 * 1024) {
          onError('Clipboard image is over 10 MB.');
          return;
        }
        final ext = content.mimeType.split('/').last;
        onImage(OutgoingFile('pasted-image.$ext', content.mimeType, bytes));
      } catch (_) {
        onError('Could not paste that image. Try attaching it from Photos.');
      }
    },
  );

  static Future<void> paste({required void Function(OutgoingFile) onImage, required void Function(String) onError, VoidCallback? textPaste}) async {
    try {
      final image = await read();
      if (image != null) {
        onImage(image);
      } else if (textPaste != null) {
        textPaste();
      } else {
        onError('Copy an image first, then paste it here.');
      }
    } catch (_) {
      onError('Could not paste that image. Copy it again or attach it from Photos.');
    }
  }

  static Widget menu(BuildContext context, EditableTextState state, {required void Function(OutgoingFile) onImage, required void Function(String) onError}) {
    final buttons = state.contextMenuButtonItems
        .map(
          (item) => item.type == ContextMenuButtonType.paste
              ? ContextMenuButtonItem(
                  type: item.type,
                  onPressed: () {
                    state.hideToolbar();
                    paste(onImage: onImage, onError: onError, textPaste: item.onPressed);
                  },
                )
              : item,
        )
        .toList();
    buttons.add(
      ContextMenuButtonItem(
        label: 'Paste image',
        onPressed: () {
          state.hideToolbar();
          paste(onImage: onImage, onError: onError);
        },
      ),
    );
    return AdaptiveTextSelectionToolbar.buttonItems(anchors: state.contextMenuAnchors, buttonItems: buttons);
  }
}
