# Full-duplex PCM16 relay for Live Voice (Gemini Live & house voice, docs/adr/doug-0036-house-voice.md, doug-0157): a local Expo module.
Pod::Spec.new do |s|
  s.name           = 'VoiceRelay'
  s.version        = '1.0.0'
  s.summary        = 'Full-duplex PCM16 WebSocket audio relay for live voice calls.'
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
