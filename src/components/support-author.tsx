"use client";
import { useState } from "react";
import { DownloadSimple, Heart } from "@phosphor-icons/react";
import { Modal } from "./ui";
import "./support-author.css";

export const wechatSupportImage = "/support/wechat-qr.jpg?v=735cedc051a7";
export const alipaySupportImage = "/support/alipay-qr.jpg?v=202b54607d3b";

type PaymentOption = {
  id: "wechat" | "alipay";
  label: string;
  src: string;
  width: number;
  height: number;
  alt: string;
  downloadName: string;
};

const PAYMENT_OPTIONS: PaymentOption[] = [
  {
    id: "wechat",
    label: "微信赞赏",
    src: wechatSupportImage,
    width: 751,
    height: 1024,
    alt: "站长的微信收款码",
    downloadName: "译洋站长微信收款码.jpg",
  },
  {
    id: "alipay",
    label: "支付宝赞赏",
    src: alipaySupportImage,
    width: 1215,
    height: 1823,
    alt: "站长的支付宝收款码",
    downloadName: "译洋站长支付宝收款码.jpg",
  },
];

function QrCard({ option }: { option: PaymentOption }) {
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  return (
    <div className={`support-qr-item support-qr-${option.id}`}>
      <div className="support-qr-label">{option.label}</div>
      <div className="support-author-code" aria-busy={status === "loading"}>
        {status !== "error" && (
          <img
            className="support-author-image"
            src={option.src}
            width={option.width}
            height={option.height}
            alt={option.alt}
            decoding="async"
            onLoad={() => setStatus("ready")}
            onError={() => setStatus("error")}
          />
        )}
        {status === "loading" && (
          <p className="support-author-image-status" role="status">
            正在载入收款码…
          </p>
        )}
        {status === "error" && (
          <p className="support-author-image-error" role="alert">
            收款码图片暂时无法载入，请稍后重试。
          </p>
        )}
      </div>
      {status === "ready" && (
        <a
          className="support-author-download"
          href={option.src}
          download={option.downloadName}
        >
          <DownloadSimple size={16} aria-hidden="true" />
          保存{option.label.replace("赞赏", "")}收款码
        </a>
      )}
    </div>
  );
}

function SupportQrBlock() {
  return (
    <div className="support-author">
      <p className="support-author-note">如果你感觉帮助到了你，可以随意赞赏站长一些。</p>
      <div className="support-qr-grid">
        {PAYMENT_OPTIONS.map((option) => (
          <QrCard key={option.id} option={option} />
        ))}
      </div>
      <p className="support-author-help">
        自愿赞赏，金额随意。打开微信或支付宝扫一扫即可，也可以保存原图后在对应 App 中识别。
      </p>
    </div>
  );
}

export function SupportSection() {
  return (
    <section className="support-zone" aria-labelledby="support-zone-heading">
      <div className="support-zone-card">
        <div className="support-zone-header">
          <span className="support-zone-badge">
            <Heart size={16} weight="fill" aria-hidden="true" />
            <span>赞赏区</span>
          </span>
          <h1 id="support-zone-heading">赞赏站长</h1>
          <p className="support-zone-lead">
            如果你感觉帮助到了你，可以随意赞赏站长一些。
          </p>
          <p className="support-zone-sub">
            译洋目前免费开放使用，你的每一份心意都会用于服务器与 AI 批改服务维护，祝你四六级高分通过！
          </p>
        </div>
        <SupportQrBlock />
      </div>
    </section>
  );
}

export default function SupportAuthor({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (value: boolean) => void;
}) {
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="赞赏站长"
      description="如果你感觉帮助到了你，可以随意赞赏站长一些。"
    >
      {open && <SupportQrBlock />}
    </Modal>
  );
}
