#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>
#import <UIKit/UIKit.h>

// The car's screen for JavaScript (DougCarScene.swift, docs/adr/doug-0130-carplay-voice.md).
@interface RCT_EXTERN_MODULE(DougCar, RCTEventEmitter)
RCT_EXTERN_METHOD(status:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(showVoice:(NSDictionary *)view resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(setState:(NSString *)id)
RCT_EXTERN_METHOD(showNotice:(NSDictionary *)view resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(showAgents:(NSDictionary *)view resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
@end

// From the app's launch on, car or no car: the keychain is opened for the car while the phone is unlocked.
@interface DougCarLaunch : NSObject
@end

@implementation DougCarLaunch
+ (void)load
{
  [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationDidFinishLaunchingNotification
                                                  object:nil
                                                   queue:nil
                                              usingBlock:^(NSNotification *note) {
                                                Class keychain = NSClassFromString(@"DougCarKeychain");
                                                SEL watch = NSSelectorFromString(@"watch");
                                                if ([keychain respondsToSelector:watch]) {
                                                  ((void (*)(id, SEL))[keychain methodForSelector:watch])(keychain, watch);
                                                }
                                              }];
}
@end
