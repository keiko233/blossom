import nodemailer from "nodemailer";

import type { EmailMessage, SmtpConfig } from "./email-config";

export async function sendSmtpEmail(
  config: SmtpConfig,
  message: EmailMessage,
): Promise<void> {
  const transport = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: config.auth
      ? { user: config.auth.username, pass: config.auth.password }
      : undefined,
  });

  try {
    await transport.sendMail({
      from: message.from,
      to: message.to,
      subject: message.subject,
      html: message.html,
      text: message.text,
    });
  } finally {
    transport.close();
  }
}
