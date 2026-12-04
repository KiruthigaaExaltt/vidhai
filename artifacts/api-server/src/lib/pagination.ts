export const DEFAULT_PAGE_SIZE = 15;
export const MAX_PAGE_SIZE = 200;

export type PaginationParams = {
  skip: number;
  limit: number;
  currentPage: number;
};

const integer = (value: unknown, fallback: number) => {
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : fallback;
};

// Accepts ?page=<1-based>&pageSize=<n> or the older ?skip=<n>&limit=<n>.
// page/pageSize win when both are sent.
export function paginateQuery(
  query: Record<string, unknown>,
  defaultLimit = DEFAULT_PAGE_SIZE,
): PaginationParams {
  const safeDefault = Math.min(MAX_PAGE_SIZE, Math.max(1, defaultLimit));
  const limit = Math.min(
    MAX_PAGE_SIZE,
    Math.max(1, integer(query.pageSize ?? query.limit, safeDefault)),
  );
  const skip =
    query.page !== undefined
      ? (Math.max(1, integer(query.page, 1)) - 1) * limit
      : Math.max(0, integer(query.skip, 0));

  return { skip, limit, currentPage: Math.floor(skip / limit) + 1 };
}

// True when the request asks for a page (any paging parameter is present).
export const wantsPage = (query: Record<string, unknown>) =>
  ["page", "pageSize", "skip", "limit"].some((key) => query[key] !== undefined && query[key] !== "");

export function paginationMetadata(
  totalCount: number,
  pagination: PaginationParams,
) {
  const safeTotal = Math.max(0, Number(totalCount) || 0);
  return {
    totalCount: safeTotal,
    currentPage: pagination.currentPage,
    pageSize: pagination.limit,
    totalPages: Math.ceil(safeTotal / pagination.limit),
  };
}

export function paginatedResponse<T>(
  data: T[],
  totalCount: number,
  pagination: PaginationParams,
) {
  return { data, ...paginationMetadata(totalCount, pagination) };
}
