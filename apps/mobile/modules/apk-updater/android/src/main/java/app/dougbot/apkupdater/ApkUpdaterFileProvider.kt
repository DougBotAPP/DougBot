package app.dougbot.apkupdater

import androidx.core.content.FileProvider

/** Dedicated FileProvider subclass so manifest merge never collides with expo-sharing/expo-file-system. */
class ApkUpdaterFileProvider : FileProvider()
