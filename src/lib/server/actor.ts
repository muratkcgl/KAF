/** İsteği yapan kişi ve isteğin bağlamı. Her yetki kararı bu bilgiyle sunucuda yeniden verilir. */
export interface RequestMeta {
  ip: string | null;
  userAgent: string | null;
}

export interface Actor extends RequestMeta {
  userId: string;
  sessionId: string;
  memberId: string | null;
  steppedUpAt: Date | null;
}
