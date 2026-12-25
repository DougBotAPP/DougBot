# How an iPhone Duo is folded (docs/adr/doug-0237-big-screens.md): a local Expo module, linked by `expo prebuild` from apps/mobile/modules.
Pod::Spec.new do |s|
  s.name           = 'DougFold'
  s.version        = '1.0.0'
  s.summary        = 'Where the fold lies across the window.'
  s.description    = s.summary
  s.license        = 'AGPL-3.0-only'
  s.author         = 'DougBot'
  s.homepage       = 'https://dougbot.app'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: 'https://github.com/DougBotAPP/dougbot.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = "**/*.{h,m,swift}"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
