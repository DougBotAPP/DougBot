# The stage behind every screen on iOS, drawn once into a shared 128x256 CGImage on CALayer.contents instead of a
# full-screen RNSVGSvgView (src/ui/Stage.tsx): a local Expo module, linked by `expo prebuild` from apps/mobile/modules.
Pod::Spec.new do |s|
  s.name           = 'StageView'
  s.version        = '1.0.0'
  s.summary        = 'Static ambient radial stage backdrop rendered to a shared CGImage.'
  s.description    = s.summary
  s.license        = 'AGPL-3.0-only'
  s.author         = 'DougBot'
  s.homepage       = 'https://dougbot.app'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: 'https://github.com/DougBotAPP/dougbot.git' }
  s.static_framework = true
  s.frameworks     = 'CoreGraphics', 'UIKit'

  s.dependency 'ExpoModulesCore'

  s.source_files = "**/*.{h,m,swift}"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
