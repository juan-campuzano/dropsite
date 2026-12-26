import nodemailer from "nodemailer";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

/** Sends email for verification and password reset links. */
export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

/** A mailer for an `smtp://` or `smtps://` URL (DROPSITE_SMTP_URL). */
export function createSmtpMailer(smtpUrl: string, from: string): Mailer {
  const transport = nodemailer.createTransport(smtpUrl);
  return {
    async send(message) {
      await transport.sendMail({ from, ...message });
    },
  };
}
