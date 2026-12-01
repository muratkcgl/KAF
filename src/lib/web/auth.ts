import "server-only";
import { cache } from "react";
import { redirect } from "next/navigation";
import { resolveSession } from "@/lib/server/auth/session";
import { hasCapability, loadAuthority, type Authority, type Capability } from "@/lib/server/authz/roles";
import { withDb } from "@/lib/server/db";
import type { Actor } from "@/lib/server/actor";
import { readCookie, requestMeta } from "./request";

/** İstek başına bir kez: çerezdeki oturumu veritabanından doğrular. */
export const currentActor = cache(async (): Promise<Actor | null> => {
  return resolveSession(await readCookie("oturum"), await requestMeta());
});

export async function requireActor(): Promise<Actor> {
  const actor = await currentActor();
  if (!actor) redirect("/giris");
  return actor;
}

export const currentAuthority = cache(async (): Promise<Authority | null> => {
  const actor = await currentActor();
  if (!actor) return null;
  return withDb((db) => loadAuthority(db, actor.memberId));
});

/** Sayfa için yetki: yoksa "yetkiniz yok" sayfasına. (Asıl denetim yine her servis çağrısında yapılır.) */
export async function requirePageCapability(cap: Capability): Promise<{ actor: Actor; authority: Authority }> {
  const actor = await requireActor();
  const authority = await currentAuthority();
  if (!hasCapability(authority, cap)) redirect("/yetkisiz");
  return { actor, authority: authority! };
}
