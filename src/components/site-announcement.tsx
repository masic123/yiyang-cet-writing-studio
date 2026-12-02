"use client";
import { useEffect, useState } from "react";
import { ArrowRight, Heart } from "@phosphor-icons/react";
import { Modal } from "./ui";
import "./site-announcement.css";
const key = "cet:site-announcement:20261201-support-station";
let seenThisSession = false;
export default function SiteAnnouncement({ open, onOpenChange, blocked, autoBlocked, onSupport }: {
  open: boolean; onOpenChange: (value: boolean) => void; blocked: boolean; autoBlocked: boolean; onSupport: () => void;
}) {
  const [autoOpen, setAutoOpen] = useState(false);
  useEffect(() => {
    let seen = seenThisSession;
    try { seen = seen || localStorage.getItem(key) === "seen"; } catch {}
    setAutoOpen(!seen);
    const seenElsewhere = (event: StorageEvent) => {
      if (event.key === key && event.newValue === "seen") { seenThisSession = true; setAutoOpen(false); }
    };
    window.addEventListener("storage", seenElsewhere);
    return () => window.removeEventListener("storage", seenElsewhere);
  }, []);
  function dismiss() {
    seenThisSession = true;
    setAutoOpen(false);
    try { localStorage.setItem(key, "seen"); } catch {}
    onOpenChange(false);
  }
  return <Modal open={(open || (autoOpen && !autoBlocked)) && !blocked} onOpenChange={value => { if (!value) dismiss(); else onOpenChange(true); }} title="临近考试，致每一位在译洋备考的同学" wide>
      <article className="developer-announcement">
        <p className="announcement-date">2026年12月1日 · 站长公告</p>
        <p>临近四六级考试，这段时间大家备考都辛苦了。</p>
        <p>最近在后台可以看到，网站的模型调用量一天比一天高。看到越来越多同学在这里一篇篇打磨作文、一句句推敲翻译，其实我心里非常欣慰；但与此同时，服务器和模型调用的成本也在持续增加，<strong>仅凭站长一人，确实难以长久维持网站的稳定运行</strong>。</p>
        <p>我做译洋的本意很简单，就是真心想帮大家把四六级成绩提上去。<strong>写作和翻译，是仅凭自学较难翻越的两座大山</strong>——没有及时、细致的反馈，很多问题很难自己察觉，所以一直希望能把这个免费好用的练习工具长久维护下去。</p>
        <p>权衡之下，我在站内开启了<strong>「赞赏区」</strong>，挂出了微信和支付宝赞赏码。如果你觉得本网站确实帮助到了你，可以酌情助力一些，让这个小站能够继续运转下去，陪伴更多同学走过备考路。</p>
        <p className="announcement-note">赞赏完全自愿，金额随意；无论是否赞赏，网站功能照常向大家开放。</p>
        <p>最后，衷心祝愿每一位认真努力的同学都能考出理想的好成绩，<strong>加油！</strong></p>
        <div className="announcement-actions">
          <button type="button" className="button primary" onClick={() => { dismiss(); onSupport(); }}><Heart size={16} weight="fill" />前往赞赏区<ArrowRight size={16} /></button>
          <button type="button" className="button secondary" onClick={dismiss}>我知道了</button>
        </div>
      </article>
    </Modal>;
}
