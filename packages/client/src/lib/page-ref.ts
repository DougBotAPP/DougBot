export {
  type AnnotationFrameworkKind,
  cleanAnnotations,
  cleanViewport,
  type PageAnnotation,
  type PageAnnotationFramework,
  type PageAnnotationFrameworkSource,
  type PageAnnotationRect,
  type PageAnnotationStyles,
  type PageRef,
  type PageViewport,
  pageRefOf,
  plainPage,
  tabInfo,
} from "@dougbot/tokens/page-ref";

/** The site's name as a person reads it: the host without `www.`. */
export const pageHost = (url: string): string => {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return url;
  }
};
