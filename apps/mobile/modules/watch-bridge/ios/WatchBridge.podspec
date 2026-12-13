# The Apple Watch's link to the phone: a local Expo module, linked by `expo prebuild` from apps/mobile/modules. It hands
# the watch app (apps/mobile/targets/watch) the session and the agents, and the phone what the watch asks for.
Pod::Spec.new do |s|
  s.name           = 'WatchBridge'
  s.version        = '1.0.0'
  s.summary        = 'The workspace and its agents on the Apple Watch.'
  s.description    = s.summary
  s.license        = 'AGPL-3.0-only'
  s.author         = 'DougBot'
  s.homepage       = 'https://dougbot.app'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: 'https://github.com/DougBotAPP/dougbot.git' }
  s.static_framework = true
  s.frameworks     = 'WatchConnectivity'

  s.dependency 'ExpoModulesCore'

  s.source_files = "**/*.{h,m,swift}"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
