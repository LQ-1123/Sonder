"use client";

import { useShallow } from "zustand/react/shallow";

/**
 * Desktop rail: messages / contacts / discover / me with an expressive tonal
 * selected state. The mobile tab bar mirrors the same destinations.
 */

import { BookMarked, Compass, MessageCircle, Sparkles, UsersRound } from "lucide-react";

import type { Route, Section } from "../model";
import { useApp } from "../store";
import { Avatar } from "../ui";
import { haptic } from "../../theme/haptics";

export function Rail({
  active,
  routeName,
  unread,
  requests,
  singlePenpalFriendId,
  navigate,
}: {
  active: Section;
  routeName?: Route["name"];
  unread: number;
  requests: number;
  singlePenpalFriendId?: string | null;
  navigate: (r: Route) => void;
}) {
  const { profile } = useApp(useShallow((state) => ({ profile: state.profile })));

  const items: Array<{
    key: string;
    label: string;
    icon: React.ReactNode;
    route: Route;
    isActive: boolean;
    badge?: number;
  }> = singlePenpalFriendId
    ? [
        {
          key: "penpal",
          label: "笔友",
          icon: <MessageCircle size={22} strokeWidth={1.7} />,
          route: { name: "chat", friendId: singlePenpalFriendId },
          isActive: routeName === "chat" || active === "chats",
          badge: unread,
        },
        {
          key: "expressions",
          label: "表达本",
          icon: <BookMarked size={22} strokeWidth={1.7} />,
          route: { name: "expressions" },
          isActive: routeName === "expressions",
        },
      ]
    : [
        {
          key: "chats",
          label: "消息",
          icon: <MessageCircle size={22} strokeWidth={1.7} />,
          route: { name: "chats" },
          isActive: active === "chats",
          badge: unread,
        },
        {
          key: "contacts",
          label: "通讯录",
          icon: <UsersRound size={22} strokeWidth={1.7} />,
          route: { name: "contacts" },
          isActive: active === "contacts",
        },
        {
          key: "discover",
          label: "发现",
          icon: <Compass size={22} strokeWidth={1.7} />,
          route: { name: "discover" },
          isActive: active === "discover",
          badge: requests,
        },
      ];

  const homeRoute: Route = singlePenpalFriendId
    ? { name: "chat", friendId: singlePenpalFriendId }
    : { name: "chats" };
  const meActive = singlePenpalFriendId
    ? routeName === "me" || routeName === "settings"
    : active === "me";

  return (
    <nav className="w4-rail" aria-label="主导航">
      <button
        className="w4-rail-brand"
        onClick={() => {
          haptic("selection");
          navigate(homeRoute);
        }}
        aria-label="Sonder 首页"
      >
        <Sparkles size={22} strokeWidth={1.7} />
      </button>
      <div className="w4-rail-top-space" style={{ height: 4 }} />
      {items.map((item) => (
        <button
          key={item.key}
          className={`w4-rail-btn ${item.isActive ? "on" : ""}`}
          onClick={() => {
            haptic("selection");
            navigate(item.route);
          }}
          aria-label={item.label}
          aria-current={item.isActive ? "page" : undefined}
        >
          {item.icon}
          <span className="w4-rail-tip">{item.label}</span>
          {item.badge ? (
            <span className="w4-rail-badge">{item.badge > 99 ? "99+" : item.badge}</span>
          ) : null}
        </button>
      ))}

      <div className="w4-rail-spacer" />

      <button
        className={`w4-rail-btn ${meActive ? "on" : ""}`}
        onClick={() => {
          haptic("selection");
          navigate({ name: "me" });
        }}
        aria-label="我"
        aria-current={meActive ? "page" : undefined}
      >
        <span className="w4-rail-avatar">
          <Avatar src={profile.avatar} name={profile.name} size={36} />
        </span>
        <span className="w4-rail-tip">我</span>
      </button>
    </nav>
  );
}
