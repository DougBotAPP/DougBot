#import <UIKit/UIKit.h>

NS_ASSUME_NONNULL_BEGIN

/// Follows the hinge of the device a window is on, and says where the fold lies across that window while it is half
/// folded. In Objective-C so an older SDK, which knows no hinge, still builds the app: there it never calls.
@interface DougFoldHinge : NSObject

/// Whether a live hinge interaction is attached to a view (false on non-foldables and iOS < 27.1).
@property (nonatomic, readonly) BOOL active;

/// `axis` is "flat", "book" (the fold runs down the window) or "table" (across it); `start` and `end` are the fold's
/// edges along the other direction, in the window's points.
- (instancetype)initWithChange:(void (^)(NSString *axis, CGFloat start, CGFloat end))change;
- (void)followView:(UIView *)view;
/// Reads it again: the window turned or was resized.
- (void)measure;
- (void)stop;

@end

NS_ASSUME_NONNULL_END
