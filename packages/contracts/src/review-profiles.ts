export const anniversaryReviewModules = ['FS', 'BTX', 'MZ', 'MC', 'HSA', 'WM'] as const;
export type AnniversaryReviewModule = (typeof anniversaryReviewModules)[number];
export type ReviewProfile =
  | AnniversaryReviewModule
  | `${AnniversaryReviewModule}-anniversary`
  | 'AHR';
