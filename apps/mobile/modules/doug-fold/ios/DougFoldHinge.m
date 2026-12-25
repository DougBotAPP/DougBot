#import "DougFoldHinge.h"

@interface DougFoldHinge ()
@property (nonatomic, copy) void (^change)(NSString *, CGFloat, CGFloat);
@property (nonatomic, weak) UIView *view;
@property (nonatomic, strong, nullable) id<UIInteraction> interaction;
@property (nonatomic) BOOL half;
@end

@implementation DougFoldHinge

- (instancetype)initWithChange:(void (^)(NSString *, CGFloat, CGFloat))change {
  if (self = [super init]) {
    _change = [change copy];
  }
  return self;
}

- (void)followView:(UIView *)view {
  [self stop];
  self.view = view;
#if defined(__IPHONE_27_1) && __IPHONE_OS_VERSION_MAX_ALLOWED >= __IPHONE_27_1
  if (@available(iOS 27.1, *)) {
    __weak DougFoldHinge *weakSelf = self;
    UIHingeInteraction *hinge =
        [[UIHingeInteraction alloc] initWithUpdateHandler:^(UIHingeInteraction *_, UIHingeInteractionUpdate *update) {
          weakSelf.half = update.hinge.status == UIHingeStatusPartiallyOpen;
          [weakSelf measure];
        }];
    [view addInteraction:hinge];
    self.interaction = hinge;
  }
#endif
}

- (void)measure {
  UIView *view = self.view;
  if (!self.half || view == nil) {
    self.change(@"flat", 0, 0);
    return;
  }
#if defined(__IPHONE_27_1) && __IPHONE_OS_VERSION_MAX_ALLOWED >= __IPHONE_27_1
  if (@available(iOS 27.1, *)) {
    for (UIViewReservedRegion *region in [view reservedRegionsOfKind:UIViewReservedRegionKind.divisionRegionKind
                                                       options:UIViewReservedRegionQueryOptionsIncludeInactive]) {
      CGRect frame = region.frame;
      // The fold runs along its region's longer side.
      if (frame.size.height > frame.size.width) {
        self.change(@"book", CGRectGetMinX(frame), CGRectGetMaxX(frame));
      } else {
        self.change(@"table", CGRectGetMinY(frame), CGRectGetMaxY(frame));
      }
      return;
    }
  }
#endif
  self.change(@"flat", 0, 0);
}

- (void)stop {
  if (self.interaction != nil) {
    [self.view removeInteraction:self.interaction];
  }
  self.interaction = nil;
  self.half = NO;
}

@end
