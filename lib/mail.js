import nodemailer from 'nodemailer'
import prisma from '@/lib/prisma'
import { getSecret } from './secrets'

/**
 * Generates a professional email layout with Ringscale branding.
 */
function generateEmailLayout({ content, appName, logoUrl, supportPhone, preheader = '' }) {
  const logo = logoUrl && logoUrl.startsWith('/') ? `https://ringscale.ai${logoUrl}` : (logoUrl || 'https://ringscale.ai/logo.png');
  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>${appName}</title>
    </head>
    <body style="margin: 0; padding: 0; background-color: #f8fafc; font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
      ${preheader ? `<div style="display: none; max-height: 0px; overflow: hidden;">${preheader}</div>` : ''}
      <div style="max-width: 600px; margin: 0 auto; padding: 40px 20px; background-color: #ffffff; border-radius: 12px; margin-top: 20px; margin-bottom: 20px; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05);">
        
        <!-- Header -->
        <div style="text-align: center; margin-bottom: 32px; border-bottom: 1px solid #f1f5f9; padding-bottom: 24px;">
          <a href="https://ringscale.ai" target="_blank" style="text-decoration: none;">
            <img src="${logo}" alt="${appName}" style="height: 90px; max-width: 100%;" />
          </a>
        </div>

        <!-- Content -->
        <div style="color: #334155; line-height: 1.6; font-size: 16px;">
          ${content}
        </div>

        <!-- Footer -->
        <div style="margin-top: 48px; padding-top: 24px; border-top: 1px solid #f1f5f9; text-align: center;">
          <div style="margin-bottom: 16px;">
            <a href="https://ringscale.ai" style="color: #2563eb; text-decoration: none; font-weight: 500; font-size: 14px; margin: 0 12px;">Visit Website</a>
            <span style="color: #cbd5e1;">|</span>
            <a href="https://calendly.com/ringscalemedia-info/ringscale-strategy-call" style="color: #2563eb; text-decoration: none; font-weight: 500; font-size: 14px; margin: 0 12px;">Book a Call</a>
          </div>
          <div style="color: #64748b; font-size: 13px; margin-bottom: 16px; line-height: 1.5;">
            Need assistance? Give us a call:<br/>
            🇮🇳 <strong>India:</strong> <a href="tel:+917827494533" style="color: #2563eb; text-decoration: none; font-weight: 600;">+91 78274 94533</a> &nbsp;|&nbsp; 
            🌎 <strong>International:</strong> <a href="tel:+14372913091" style="color: #2563eb; text-decoration: none; font-weight: 600;">+1 437-291-3091</a>
          </div>
          <p style="color: #94a3b8; font-size: 12px; margin-bottom: 0;">
            &copy; ${new Date().getFullYear()} ${appName}. All rights reserved.<br/>
            This is an automated email, please do not reply.
          </p>
        </div>
      </div>
    </body>
    </html>
  `;
}

/**
 * Creates a fresh transporter each time it is called so that environment
 * variables (and any encrypted secrets) are resolved at send-time rather
 * than at module-import time.  This avoids the 535 "Username and Password
 * not accepted" error that occurs when the module is loaded before the
 * runtime environment is fully initialised.
 */
function getTransporter() {
  return nodemailer.createTransport({
    host: process.env.EMAIL_SERVER_HOST || 'smtp.gmail.com',
    port: parseInt(process.env.EMAIL_SERVER_PORT || '587'),
    secure: process.env.EMAIL_SERVER_PORT === '465', // true for 465, false for other ports
    auth: {
      user: getSecret('EMAIL_SERVER_USER'),
      pass: getSecret('EMAIL_SERVER_PASSWORD'),
    },
    tls: {
      rejectUnauthorized: false // Helps in some environments
    }
  })
}

// After the SMTP server rejects our login (wrong or revoked password), every later
// send would fail the same way. Stop trying for a while so one bad password doesn't
// produce a thousand stack traces (and so Gmail doesn't lock the account for repeated
// bad logins). Restarting the app after fixing the password clears this.
const SMTP_AUTH_PAUSE_MS = 10 * 60 * 1000
let smtpAuthFailedAt = 0

/** True while sends are paused because the SMTP login was just rejected. */
export function isSmtpAuthBlocked() {
  return smtpAuthFailedAt > 0 && Date.now() - smtpAuthFailedAt < SMTP_AUTH_PAUSE_MS
}

function smtpAuthError() {
  const host = process.env.EMAIL_SERVER_HOST || 'smtp.gmail.com'
  const err = new Error(`SMTP login rejected by ${host}; email sending paused. Check EMAIL_SERVER_USER / EMAIL_SERVER_PASSWORD (Gmail needs an App Password) and restart the app.`)
  err.code = 'EAUTH'
  err.stack = err.message // the nodemailer stack adds nothing here
  return err
}

function recordSmtpAuthFailure(error) {
  if (!isSmtpAuthBlocked()) {
    console.error(`[Mail] SMTP login rejected: ${error.response || error.message}. Pausing all email for ${SMTP_AUTH_PAUSE_MS / 60000} minutes.`)
  }
  smtpAuthFailedAt = Date.now()
}

/** Sends one email, failing fast (without contacting the server) while the login is known to be bad. */
async function sendMail(mailOptions) {
  if (isSmtpAuthBlocked()) throw smtpAuthError()
  try {
    return await getTransporter().sendMail(mailOptions)
  } catch (error) {
    if (error?.code === 'EAUTH') {
      recordSmtpAuthFailure(error)
      throw smtpAuthError()
    }
    throw error
  }
}

/**
 * Checks the SMTP login without sending anything. Returns null when it works,
 * or a short reason when it doesn't. Use before a large batch of emails.
 */
export async function verifyEmailTransport() {
  if (isSmtpAuthBlocked()) return smtpAuthError().message
  try {
    await getTransporter().verify()
    return null
  } catch (error) {
    if (error?.code === 'EAUTH') {
      recordSmtpAuthFailure(error)
      return smtpAuthError().message
    }
    return error?.message || 'SMTP check failed'
  }
}

/**
 * Fetches dynamic email and branding settings from the database.
 */
async function getEmailSettings() {
  try {
    const settings = await prisma.globalSetting.findMany()
    const settingsMap = settings.reduce((acc, curr) => {
      acc[curr.key] = curr.value
      return acc
    }, {})

    let logoUrl = settingsMap.branding?.logoUrl || 'https://ringscale.ai/logo.png'
    if (logoUrl.startsWith('/')) {
      logoUrl = `https://ringscale.ai${logoUrl}`
    }

    return {
      appName: settingsMap.branding?.appName || 'Ringscale AI',
      logoUrl,
      supportPhone: settingsMap.branding?.supportPhone || '+14372913099',
      ...settingsMap.email
    }
  } catch (error) {
    console.error('Error fetching email settings:', error)
    return {
      appName: 'Ringscale AI',
      logoUrl: 'https://ringscale.ai/logo.png',
      supportPhone: '+14372913099',
      from: '"Ringscale AI" <noreply@ringscale.ai>'
    }
  }
}

/**
 * Determines the support phone number based on user's country (using phone number).
 */
async function getSupportPhone(email) {
  try {
    const user = await prisma.user.findUnique({ where: { email: email.toLowerCase() } })
    if (user && user.phone) {
      const cleanPhone = user.phone.replace(/\D/g, '')
      
      // If phone starts with +91 or is 12 digits starting with 91 or is exactly 10 digits
      if (
        user.phone.startsWith('+91') || 
        (cleanPhone.startsWith('91') && cleanPhone.length === 12) ||
        cleanPhone.length === 10
      ) {
        return '+917827494533' // Indian clients
      }
      
      // If the phone has a different country code, treat as out of India
      if (user.phone.startsWith('+') && !user.phone.startsWith('+91')) {
        return '+14372913091' // Out of India clients
      }
      
      // If it's a 11-digit number starting with 1 (US/Canada)
      if (cleanPhone.length === 11 && cleanPhone.startsWith('1')) {
        return '+14372913091'
      }
    }
  } catch (error) {
    console.error('Error fetching user for support phone:', error)
  }
  // Default to Indian number for new signups or unknown
  return '+917827494533'
}

/**
 * Sends a 6-digit OTP verification email to the user.
 * 
 * @param {string} email - Recipient email address
 * @param {string} otp - 6-digit verification code
 * @returns {Promise} - Result of the email sending operation
 */
export async function sendOTPEmail(email, otp) {
  const settings = await getEmailSettings()
  const appName = settings.appName || 'Ringscale AI'
  const logoUrl = settings.logoUrl || 'https://ringscale.ai/logo.png'
  const supportPhone = await getSupportPhone(email)
  const mailOptions = {
    from: process.env.EMAIL_FROM || '"Ringscale AI" <noreply@ringscale.ai>',
    to: email,
    subject: `Verify your account - ${otp}`,
    html: generateEmailLayout({
      appName, logoUrl, supportPhone,
      preheader: 'Secure Verification',
      content: `
        <div style="text-align: center;">
          <p style="color: #1e293b; font-size: 16px; margin-bottom: 20px;">Use the following code to verify your email address:</p>
          <div style="font-size: 32px; font-weight: 800; letter-spacing: 8px; color: #1e293b; padding: 15px; background: #f8fafc; border: 2px solid #e2e8f0; border-radius: 8px; display: inline-block;">
            ${otp}
          </div>
          <p style="color: #64748b; font-size: 14px; margin-top: 20px;">This code will expire in 10 minutes.</p>
        </div>
      `
    })
  }

  try {
    return await sendMail(mailOptions)
  } catch (error) {
    console.error('Error sending OTP email:', error)
    throw new Error('Failed to send verification email. Please check your SMTP settings.')
  }
}

/**
 * Sends a password reset link email.
 *
 * @param {string} email      - Recipient email address
 * @param {string} name       - Recipient name
 * @param {string} resetToken - Secure reset token
 */
export async function sendPasswordResetEmail(email, name, resetToken) {
  const settings = await getEmailSettings()
  const appName = settings.appName || 'Ringscale AI'
  
  // Use BASE_URL, NEXTAUTH_URL, or determine based on environment
  let appUrl = process.env.BASE_URL || process.env.NEXTAUTH_URL || 'https://ringscale.ai'
  if (process.env.NODE_ENV === 'development' && appUrl.includes('ringscale.ai')) {
    appUrl = 'http://localhost:3000'
  }
  
  const resetUrl = `${appUrl}/reset-password?token=${resetToken}`

  const mailOptions = {
    from: process.env.EMAIL_FROM || `"${appName}" <noreply@ringscale.ai>`,
    to: email,
    subject: `Reset your ${appName} password`,
    html: generateEmailLayout({
      appName, logoUrl: settings.logoUrl || 'https://ringscale.ai/logo.png', supportPhone: await getSupportPhone(email),
      preheader: 'Reset your password',
      content: `
          <p style="margin-bottom: 16px;">Hey ${name || 'there'},</p>
          <p style="margin-bottom: 24px;">We received a request to reset your password. Click the button below to create a new password.</p>
          <div style="text-align: left; margin-bottom: 32px;">
            <a href="${resetUrl}" style="display: inline-block; padding: 14px 32px; background-color: #2563eb; color: #ffffff; text-decoration: none; font-weight: 700; border-radius: 8px; font-size: 16px; box-shadow: 0 4px 6px -1px rgba(37, 99, 235, 0.3);">Reset My Password</a>
          </div>
          <div style="background-color: #fef3c7; border-left: 4px solid #f59e0b; padding: 16px 20px; border-radius: 0 8px 8px 0; margin-bottom: 28px;">
            <p style="margin: 0; color: #92400e; font-size: 14px; font-weight: 600;">⏳ This link will expire in <strong>1 hour</strong>. After that, you'll need to request a new one.</p>
          </div>
          <p style="font-size: 13px; color: #64748b; margin-bottom: 24px;">If the button doesn't work, copy and paste this link into your browser:<br/><a href="${resetUrl}" style="color: #2563eb; word-break: break-all;">${resetUrl}</a></p>
          <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px 20px; margin-bottom: 28px;">
            <p style="margin: 0; color: #64748b; font-size: 13px;">🔒 <strong>Didn't request this?</strong> If you didn't request a password reset, you can safely ignore this email. Your password will not change.</p>
          </div>
      `
    })
  }

  try {
    return await sendMail(mailOptions)
  } catch (error) {
    console.error('Error sending password reset email:', error)
    throw new Error('Failed to send password reset email. Please check your SMTP settings.')
  }
}

/**
 * Sends a subscription purchase confirmation email to the user.
 * 
 * @param {string} email - Recipient email address
 * @param {Object} details - Subscription and payment details
 * @returns {Promise} - Result of the email sending operation
 */
export async function sendSubscriptionEmail(email, details) {
  const { 
    planName, 
    credits, 
    amount, 
    currency, 
    planEndsAt, 
    receiptUrl, 
    invoicePdf 
  } = details

  const formattedDate = planEndsAt ? new Date(planEndsAt).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric'
  }) : 'N/A'

  const settings = await getEmailSettings()
  const appName = settings.appName || 'Ringscale AI'
  const logoUrl = settings.logoUrl || 'https://ringscale.ai/logo.png'
  const supportPhone = await getSupportPhone(email)
  const mailOptions = {
    from: process.env.EMAIL_FROM || `"${appName}" <noreply@ringscale.ai>`,
    to: email,
    subject: `Subscription Confirmed: ${planName} Plan Active`,
    html: generateEmailLayout({
      appName, logoUrl, supportPhone,
      preheader: 'Subscription Confirmed',
      content: `
        <div style="padding: 25px; background-color: #f8fafc; border-radius: 12px; border: 1px solid #f1f5f9; margin-bottom: 25px;">
          <h2 style="color: #1e293b; font-size: 18px; margin-top: 0; margin-bottom: 20px;">Welcome to the ${planName} Plan!</h2>
          <table style="width: 100%; border-collapse: collapse;">
            <tr>
              <td style="padding: 8px 0; color: #64748b; font-size: 14px;">Plan Type</td>
              <td style="padding: 8px 0; color: #1e293b; font-size: 14px; font-weight: 700; text-align: right;">${planName}</td>
            </tr>
            <tr>
              <td style="padding: 8px 0; color: #64748b; font-size: 14px;">Credits Added</td>
              <td style="padding: 8px 0; color: #2563eb; font-size: 14px; font-weight: 700; text-align: right;">+${credits} Credits</td>
            </tr>
            <tr>
              <td style="padding: 8px 0; color: #64748b; font-size: 14px;">Amount Paid</td>
              <td style="padding: 8px 0; color: #1e293b; font-size: 14px; font-weight: 700; text-align: right;">${amount} ${currency.toUpperCase()}</td>
            </tr>
            <tr>
              <td style="padding: 8px 0; color: #64748b; font-size: 14px;">Valid Until</td>
              <td style="padding: 8px 0; color: #1e293b; font-size: 14px; font-weight: 700; text-align: right;">${formattedDate}</td>
            </tr>
          </table>
        </div>
        <div style="text-align: center; margin-bottom: 25px;">
          <a href="${process.env.NEXTAUTH_URL}/dashboard" style="display: inline-block; padding: 12px 24px; background-color: #2563eb; color: #ffffff; text-decoration: none; font-weight: 600; border-radius: 8px;">Go to Dashboard</a>
        </div>
        ${receiptUrl || invoicePdf ? `
        <div style="padding: 15px; border: 1px dashed #e2e8f0; border-radius: 8px; text-align: center; margin-bottom: 25px;">
          <p style="color: #64748b; font-size: 13px; margin: 0 0 10px 0;">Need a copy of your invoice?</p>
          ${invoicePdf ? `<a href="${invoicePdf}" style="color: #2563eb; text-decoration: underline; font-size: 13px; margin: 0 10px;">Download PDF Invoice</a>` : ''}
          ${receiptUrl ? `<a href="${receiptUrl}" style="color: #2563eb; text-decoration: underline; font-size: 13px; margin: 0 10px;">View Online Receipt</a>` : ''}
        </div>
        ` : ''}
      `
    })
  }

  try {
    return await sendMail(mailOptions)
  } catch (error) {
    console.error('Error sending subscription email:', error)
    // We don't throw here to avoid failing the payment processing if email fails
    return null
  }
}

/**
 * Sends a personalized welcome email to new users after registration.
 * 
 * @param {string} email - Recipient email address
 * @param {string} name - Recipient name
 * @returns {Promise} - Result of the email sending operation
 */
export async function sendWelcomeEmail(email, name, plan, credits) {
  const settings = await getEmailSettings()
  const appName = settings.appName || 'Ringscale AI'
  const supportPhone = await getSupportPhone(email)
  const appNameUpper = appName.toUpperCase()

  const loginUrl = `${process.env.NEXTAUTH_URL}/login`
  const bookMeeting = 'https://calendly.com/ringscalemedia-info/ringscale-strategy-call'
  
  const mailOptions = {
    from: process.env.EMAIL_FROM || `"${appName}" <noreply@ringscale.ai>`,
    to: email,
    subject: `Welcome to ${appName}! 👋 - ${plan.charAt(0).toUpperCase() + plan.slice(1).replace('_', ' ')} Plan Active`,
    html: generateEmailLayout({
      appName, logoUrl: settings.logoUrl || 'https://ringscale.ai/logo.png', supportPhone,
      preheader: 'Welcome to Ringscale AI',
      content: `
          <div style="text-align: center; margin-bottom: 32px;">
            <h2 style="color: #1e293b; font-size: 24px; font-weight: 800; margin-bottom: 8px;">Welcome to ${appName}! 🎉</h2>
            <p style="color: #64748b; font-size: 16px; margin: 0;">Your local SEO journey starts here.</p>
          </div>
          
          <p style="margin-bottom: 24px; font-size: 16px;">Hi ${name || 'there'},</p>
          <p style="margin-bottom: 24px; font-size: 16px; line-height: 1.6;">We're thrilled to have you on board! Your account is now active and fully equipped to help you dominate local search rankings and grow your business with data-driven insights.</p>
          
          <div style="background: #f8fafc; padding: 24px; border-radius: 12px; border: 1px solid #e2e8f0; margin-bottom: 32px;">
            <table style="width: 100%; border-collapse: collapse;">
              <tr>
                <td style="padding-bottom: 8px;">
                  <p style="margin: 0; color: #64748b; font-size: 13px; text-transform: uppercase; letter-spacing: 0.05em; font-weight: 600;">Selected Plan</p>
                  <p style="margin: 4px 0 0 0; color: #1e293b; font-size: 20px; font-weight: 700;">${plan.charAt(0).toUpperCase() + plan.slice(1).replace('_', ' ')} Plan</p>
                </td>
                <td style="padding-bottom: 8px; text-align: right;">
                  <p style="margin: 0; color: #64748b; font-size: 13px; text-transform: uppercase; letter-spacing: 0.05em; font-weight: 600;">Initial Credits</p>
                  <p style="margin: 4px 0 0 0; color: #2563eb; font-size: 24px; font-weight: 800;">${credits}</p>
                </td>
              </tr>
            </table>
          </div>
          
          <p style="margin-bottom: 24px; font-size: 16px;">Everything is set up on our end. To get started and make the most out of your trial, we highly recommend booking a quick strategy call. We'll walk you through the platform and answer any questions you might have.</p>
          
          <div style="text-align: center; margin-bottom: 32px;">
            <a href="${loginUrl}" style="display: inline-block; padding: 14px 28px; background-color: #2563eb; color: #ffffff; text-decoration: none; font-weight: 600; border-radius: 8px; font-size: 16px; box-shadow: 0 4px 6px -1px rgba(37, 99, 235, 0.2); margin: 8px;">Log in to Dashboard</a>
            <a href="${bookMeeting}" style="display: inline-block; padding: 14px 28px; background-color: #ffffff; color: #1e293b; text-decoration: none; font-weight: 600; border-radius: 8px; font-size: 16px; border: 2px solid #e2e8f0; margin: 8px;">Book a Strategy Call</a>
          </div>
          <p style="margin-bottom: 24px; text-align: center; color: #64748b; font-size: 14px;">We don't want you to miss any time from your trial! Please give us a quick call or book a meeting so we can make sure everything is good to go.</p>
      `
    })
  }

  try {
    return await sendMail(mailOptions)
  } catch (error) {
    console.error('Error sending welcome email:', error)
    // We don't throw here to avoid failing registration if email fails
    return null
  }
}

/**
 * Sends a trial-ending reminder email to a trial user (sent when ~7 days remain).
 *
 * @param {string} email - Recipient email address
 * @param {string} name  - Recipient name
 * @param {Date}   trialEndsAt - When the trial expires
 */
export async function sendTrialEndingEmail(email, name, trialEndsAt) {
  const settings = await getEmailSettings()
  const appName = settings.appName || 'Ringscale AI'
  const supportPhone = await getSupportPhone(email)
  const bookMeeting = 'https://calendly.com/ringscalemedia-info/ringscale-strategy-call'

  const formattedDate = trialEndsAt
    ? new Date(trialEndsAt).toLocaleDateString('en-US', {
        year: 'numeric',
        month: 'long',
        day: 'numeric'
      })
    : 'soon'

  const mailOptions = {
    from: process.env.EMAIL_FROM || `"${appName}" <noreply@ringscale.ai>`,
    to: email,
    subject: `⏳ Your ${appName} 7-Day Trial is Ending – Don't Lose Access!`,
    html: generateEmailLayout({
      appName, logoUrl: settings.logoUrl || 'https://ringscale.ai/logo.png', supportPhone,
      preheader: 'Your 7-Day Trial is Ending',
      content: `
          <p style="margin-bottom: 16px;">Hey ${name || 'there'},</p>
          <p style="margin-bottom: 24px;">Just a heads-up — your <strong>free 7-day trial</strong> is coming to an end on <strong>${formattedDate}</strong>.</p>
          <div style="background-color: #fef3c7; border-left: 4px solid #f59e0b; padding: 20px; border-radius: 0 8px 8px 0; margin-bottom: 28px;">
            <p style="margin: 0; color: #92400e; font-weight: 600;">⚠️ After your trial ends, you will lose access to your heatmaps, local SEO tools, and analytics dashboard.</p>
          </div>
          <p style="margin-bottom: 24px;">Upgrade now to keep your rankings growing and maintain uninterrupted access to all your data.</p>
          <div style="text-align: left; margin-bottom: 32px;">
            <a href="${process.env.NEXTAUTH_URL}/dashboard/billing" style="display: inline-block; padding: 14px 32px; background-color: #2563eb; color: #ffffff; text-decoration: none; font-weight: 700; border-radius: 8px; font-size: 16px; box-shadow: 0 4px 6px -1px rgba(37, 99, 235, 0.2); margin-right: 15px;">Upgrade My Account</a>
            <a href="${bookMeeting}" style="display: inline-block; padding: 14px 32px; background-color: #f8fafc; color: #1e293b; text-decoration: none; font-weight: 700; border-radius: 8px; font-size: 16px; border: 1px solid #e2e8f0;">Book a Strategy Call</a>
          </div>
          <p style="margin-bottom: 24px;">Have questions? Call us at <strong>${supportPhone}</strong> — we'd love to help you get the most out of ${appName}.</p>
      `
    })
  }

  try {
    return await sendMail(mailOptions)
  } catch (error) {
    console.error('Error sending trial ending email:', error)
    return null
  }
}

/**
 * Sends a 7-day subscription expiration reminder to the user.
 */
export async function sendSubscriptionEndingReminderEmail(email, name, planName, planEndsAt) {
  const settings = await getEmailSettings()
  const appName = settings.appName || 'Ringscale AI'
  const supportPhone = await getSupportPhone(email)
  
  const formattedDate = planEndsAt ? new Date(planEndsAt).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric'
  }) : 'soon'

  const mailOptions = {
    from: process.env.EMAIL_FROM || `"${appName}" <noreply@ringscale.ai>`,
    to: email,
    subject: `Action Required: Your ${appName} subscription is expiring in 7 days`,
    html: generateEmailLayout({
      appName, logoUrl: settings.logoUrl || 'https://ringscale.ai/logo.png', supportPhone,
      preheader: 'Subscription Expiring Soon',
      content: `
          <p>Hi ${name || 'there'},</p>
          <p>This is a quick reminder that your <strong>${planName}</strong> plan is set to expire on <strong>${formattedDate}</strong>.</p>
          <div style="background-color: #fffbeb; padding: 20px; border-left: 4px solid #f59e0b; margin: 24px 0;">
            <p style="margin: 0; color: #b45309;">To ensure uninterrupted access to your local SEO tools, heatmaps, and analytics, please renew your subscription before it ends.</p>
          </div>
          <div style="text-align: center; margin: 32px 0;">
            <a href="${process.env.NEXTAUTH_URL}/dashboard/billing" style="display: inline-block; padding: 14px 32px; background-color: #2563eb; color: #ffffff; text-decoration: none; font-weight: 700; border-radius: 8px; font-size: 16px;">Renew Subscription</a>
          </div>
          <p>If you have any questions or need assistance, feel free to reply to this email or call our team at <strong>${supportPhone}</strong>.</p>
      `
    })
  }

  try {
    return await sendMail(mailOptions)
  } catch (error) {
    console.error('Error sending subscription reminder email:', error)
    return null
  }
}

/**
 * Sends a notification to the admin/sales team when a user's subscription is expiring.
 */
export async function sendSubscriptionEndingAdminNotification(adminEmail, user, planName) {
  const formattedDate = user.planEndsAt ? new Date(user.planEndsAt).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric'
  }) : 'soon'

  const settings = await getEmailSettings()
  const appName = settings.appName || 'Ringscale AI'
  const logoUrl = settings.logoUrl || 'https://ringscale.ai/logo.png'
  const supportPhone = settings.supportPhone || '+14372913091'
  const mailOptions = {
    from: process.env.EMAIL_FROM || '"Ringscale AI Admin" <noreply@ringscale.ai>',
    to: adminEmail,
    subject: `Renewal Follow-up: ${user.name || user.email}'s subscription expires in 7 days`,
    html: generateEmailLayout({
      appName, logoUrl, supportPhone,
      preheader: 'Subscription Expiring Soon',
      content: `
        <h2 style="color: #1e293b; margin-top: 0;">Subscription Expiring Soon</h2>
        <p>This is an automated notification for the sales team to follow up regarding a pending renewal.</p>
        <table style="width: 100%; border-collapse: collapse; margin-top: 20px;">
          <tr>
            <td style="padding: 10px; border: 1px solid #e2e8f0; background: #f8fafc; font-weight: bold; width: 30%;">User</td>
            <td style="padding: 10px; border: 1px solid #e2e8f0;">${user.name || 'N/A'} (${user.email})</td>
          </tr>
          <tr>
            <td style="padding: 10px; border: 1px solid #e2e8f0; background: #f8fafc; font-weight: bold;">Phone</td>
            <td style="padding: 10px; border: 1px solid #e2e8f0;">${user.phone || 'Not provided'}</td>
          </tr>
          <tr>
            <td style="padding: 10px; border: 1px solid #e2e8f0; background: #f8fafc; font-weight: bold;">Plan</td>
            <td style="padding: 10px; border: 1px solid #e2e8f0;">${planName}</td>
          </tr>
          <tr>
            <td style="padding: 10px; border: 1px solid #e2e8f0; background: #f8fafc; font-weight: bold;">Expiration Date</td>
            <td style="padding: 10px; border: 1px solid #e2e8f0;">${formattedDate}</td>
          </tr>
        </table>
        <p style="margin-top: 20px;">Please reach out to this user to assist with their renewal process.</p>
      `
    })
  }

  try {
    return await sendMail(mailOptions)
  } catch (error) {
    console.error('Error sending admin notification email:', error)
    return null
  }
}

/**
 * Sends a critical error alert to the admin email.
 */
export async function sendAdminErrorAlertEmail(adminEmail, context, errorDetails, additionalData = {}) {
  const settings = await getEmailSettings()
  const appName = settings.appName || 'Ringscale AI'
  const logoUrl = settings.logoUrl || 'https://ringscale.ai/logo.png'
  const supportPhone = settings.supportPhone || '+14372913091'
  const mailOptions = {
    from: process.env.EMAIL_FROM || '"Ringscale Error System" <noreply@ringscale.ai>',
    to: adminEmail,
    subject: `🚨 SYSTEM ALERT: Error in ${context}`,
    html: generateEmailLayout({
      appName, logoUrl, supportPhone,
      preheader: 'Critical System Error',
      content: `
        <div style="background-color: #fef2f2; border: 1px solid #f87171; border-radius: 8px; padding: 20px;">
          <h2 style="color: #b91c1c; margin-top: 0;">🚨 Critical System Error Detected</h2>
          <table style="width: 100%; border-collapse: collapse; margin-top: 20px; background: white;">
            <tr>
              <td style="padding: 10px; border: 1px solid #fca5a5; font-weight: bold; width: 25%;">Context</td>
              <td style="padding: 10px; border: 1px solid #fca5a5; color: #b91c1c;">${context}</td>
            </tr>
            <tr>
              <td style="padding: 10px; border: 1px solid #fca5a5; font-weight: bold;">Time (UTC)</td>
              <td style="padding: 10px; border: 1px solid #fca5a5;">${new Date().toISOString()}</td>
            </tr>
            <tr>
              <td style="padding: 10px; border: 1px solid #fca5a5; font-weight: bold;">Error Message</td>
              <td style="padding: 10px; border: 1px solid #fca5a5;">${errorDetails?.message || 'Unknown Error'}</td>
            </tr>
          </table>
          <h3 style="color: #7f1d1d; margin-top: 20px;">Stack Trace</h3>
          <pre style="background: #1e293b; color: #f8fafc; padding: 15px; border-radius: 4px; overflow-x: auto; font-size: 12px;">${errorDetails?.stack || 'No stack trace available'}</pre>
          <h3 style="color: #7f1d1d;">Additional Data</h3>
          <pre style="background: #f1f5f9; color: #334155; padding: 15px; border-radius: 4px; border: 1px solid #cbd5e1; overflow-x: auto; font-size: 12px;">${JSON.stringify(additionalData, null, 2)}</pre>
        </div>
      `
    })
  }

  try {
    return await sendMail(mailOptions)
  } catch (error) {
    console.error('CRITICAL: Failed to send error alert email:', error)
    return null
  }
}

/**
 * Sends a welcome email containing generated credentials to users registering via GMB.
 */
export async function sendGMBWelcomeEmail(email, name, plan, credits, password) {
  const settings = await getEmailSettings()
  const appName = settings.appName || 'Ringscale AI'
  const supportPhone = await getSupportPhone(email)
  const appNameUpper = appName.toUpperCase()

  const loginUrl = `${process.env.NEXTAUTH_URL}/login`
  const bookMeeting = 'https://calendly.com/ringscalemedia-info/ringscale-strategy-call'
  
  const mailOptions = {
    from: process.env.EMAIL_FROM || `"${appName}" <noreply@ringscale.ai>`,
    to: email,
    subject: `Welcome to ${appName}! 👋 - ${plan.charAt(0).toUpperCase() + plan.slice(1).replace('_', ' ')} Plan Active`,
    html: generateEmailLayout({
      appName, logoUrl: settings.logoUrl || 'https://ringscale.ai/logo.png', supportPhone,
      preheader: 'Welcome to Ringscale AI',
      content: `
          <div style="text-align: center; margin-bottom: 32px;">
            <h2 style="color: #1e293b; font-size: 24px; font-weight: 800; margin-bottom: 8px;">Welcome to ${appName}! 🎉</h2>
            <p style="color: #64748b; font-size: 16px; margin: 0;">Your local SEO journey starts here.</p>
          </div>
          
          <p style="margin-bottom: 24px; font-size: 16px;">Hi ${name || 'there'},</p>
          <p style="margin-bottom: 24px; font-size: 16px; line-height: 1.6;">We're thrilled to have you on board! Your account is now active and fully equipped to help you dominate local search rankings and grow your business with data-driven insights.</p>
          
          <div style="background: #f8fafc; padding: 24px; border-radius: 12px; border: 1px solid #e2e8f0; margin-bottom: 32px;">
            <table style="width: 100%; border-collapse: collapse; margin-bottom: 16px;">
              <tr>
                <td style="padding-bottom: 8px;">
                  <p style="margin: 0; color: #64748b; font-size: 13px; text-transform: uppercase; letter-spacing: 0.05em; font-weight: 600;">Selected Plan</p>
                  <p style="margin: 4px 0 0 0; color: #1e293b; font-size: 20px; font-weight: 700;">${plan.charAt(0).toUpperCase() + plan.slice(1).replace('_', ' ')} Plan</p>
                </td>
                <td style="padding-bottom: 8px; text-align: right;">
                  <p style="margin: 0; color: #64748b; font-size: 13px; text-transform: uppercase; letter-spacing: 0.05em; font-weight: 600;">Initial Credits</p>
                  <p style="margin: 4px 0 0 0; color: #2563eb; font-size: 24px; font-weight: 800;">${credits}</p>
                </td>
              </tr>
            </table>
            
            <div style="border-top: 1px solid #e2e8f0; padding-top: 16px;">
              <p style="margin: 0; color: #64748b; font-size: 13px; text-transform: uppercase; letter-spacing: 0.05em; font-weight: 600;">Your Login Credentials</p>
              <p style="margin: 8px 0 4px 0; color: #334155; font-size: 15px;"><strong>Email:</strong> ${email}</p>
              <p style="margin: 4px 0; color: #334155; font-size: 15px;"><strong>Temporary Password:</strong> <code style="background-color: #f1f5f9; padding: 4px 8px; border-radius: 4px; font-family: monospace; font-size: 16px; border: 1px solid #e2e8f0;">${password}</code></p>
              <p style="margin: 12px 0 0 0; color: #ef4444; font-size: 13px; font-weight: 600;">⚠️ Please change your password immediately after logging in.</p>
            </div>
          </div>
          
          <p style="margin-bottom: 24px; font-size: 16px;">Everything is set up on our end. To get started and make the most out of your trial, we highly recommend booking a quick strategy call. We'll walk you through the platform and answer any questions you might have.</p>
          
          <div style="text-align: center; margin-bottom: 32px;">
            <a href="${loginUrl}" style="display: inline-block; padding: 14px 28px; background-color: #2563eb; color: #ffffff; text-decoration: none; font-weight: 600; border-radius: 8px; font-size: 16px; box-shadow: 0 4px 6px -1px rgba(37, 99, 235, 0.2); margin: 8px;">Log in to Dashboard</a>
            <a href="${bookMeeting}" style="display: inline-block; padding: 14px 28px; background-color: #ffffff; color: #1e293b; text-decoration: none; font-weight: 600; border-radius: 8px; font-size: 16px; border: 2px solid #e2e8f0; margin: 8px;">Book a Strategy Call</a>
          </div>
          <p style="margin-bottom: 24px; text-align: center; color: #64748b; font-size: 14px;">We don't want you to miss any time from your trial! Please give us a quick call or book a meeting so we can make sure everything is good to go.</p>
      `
    })
  }

  try {
    return await sendMail(mailOptions)
  } catch (error) {
    console.error('Error sending GMB welcome email:', error)
    return null
  }
}

/**
 * Sends an email containing the initial audit report to the user.
 */
export async function sendGMBAuditEmail(email, name, auditReport) {
  const settings = await getEmailSettings()
  const appName = settings.appName || 'Ringscale AI'
  const supportPhone = await getSupportPhone(email)
  const appNameUpper = appName.toUpperCase()

  const publicAuditUrl = `${process.env.NEXTAUTH_URL}/public/audit/${auditReport.projectId}`
  const bookMeeting = 'https://calendly.com/ringscalemedia-info/ringscale-strategy-call'
  
  // Audit Metrics
  const optimizationScore = auditReport?.metrics?.optimizationScore || 0;
  const rating = auditReport?.businessInfo?.rating || 0;
  const reviewCount = auditReport?.businessInfo?.reviewCount || 0;
  const aiKeywords = auditReport?.keywords?.aiSuggested?.slice(0, 3) || [];
  const topKeywords = auditReport?.keywords?.topRanked?.slice(0, 3) || [];

  const mailOptions = {
    from: process.env.EMAIL_FROM || `"${appName}" <noreply@ringscale.ai>`,
    to: email,
    subject: `Your ${appName} Initial Audit Report is Ready 🚀`,
    html: generateEmailLayout({
      appName, logoUrl: settings.logoUrl || 'https://ringscale.ai/logo.png', supportPhone,
      preheader: 'Your Initial Audit Report',
      content: `
          <p style="margin-bottom: 24px;">Hey ${name || 'there'},</p>
          <p style="margin-bottom: 24px;">We've just completed an initial local SEO audit for your business profile. Here is a quick summary of the results:</p>
          <div style="background-color: #f8fafc; padding: 24px; border-radius: 12px; border: 1px solid #e2e8f0; margin-bottom: 32px;">
            <h2 style="margin-top: 0; color: #1e293b; font-size: 18px;">Initial Audit Report</h2>
            <div style="margin-bottom: 20px; display: flex; gap: 20px;">
              <div style="flex: 1;">
                <p style="margin: 0; color: #64748b; font-size: 13px; text-transform: uppercase; font-weight: 600;">Optimization Score</p>
                <p style="margin: 4px 0 0 0; color: #2563eb; font-size: 24px; font-weight: 800;">${optimizationScore}/100</p>
              </div>
              <div style="flex: 1;">
                <p style="margin: 0; color: #64748b; font-size: 13px; text-transform: uppercase; font-weight: 600;">Google Rating</p>
                <p style="margin: 4px 0 0 0; color: #1e293b; font-size: 20px; font-weight: 700;">⭐ ${rating} (${reviewCount} reviews)</p>
              </div>
            </div>
            <div style="margin-bottom: 20px;">
              <p style="margin: 0 0 8px 0; color: #64748b; font-size: 13px; text-transform: uppercase; font-weight: 600;">AI Suggested Keywords for Growth</p>
              <ul style="margin: 0; padding-left: 20px; color: #334155; font-size: 14px;">
                ${aiKeywords.map(kw => `<li>${kw}</li>`).join('')}
              </ul>
            </div>
            <div>
              <p style="margin: 0 0 8px 0; color: #64748b; font-size: 13px; text-transform: uppercase; font-weight: 600;">Top Ranked Keywords</p>
              <ul style="margin: 0; padding-left: 20px; color: #334155; font-size: 14px;">
                ${topKeywords.map(kw => `<li>${kw}</li>`).join('')}
              </ul>
            </div>
          </div>
          <p style="margin-bottom: 32px;">To dive deeper into your competitors, local rankings, and full heatmap analytics, click the link below to view your complete audit report and download it as a PDF!</p>
          <div style="text-align: left; margin-bottom: 32px;">
            <a href="${publicAuditUrl}" style="display: inline-block; padding: 14px 32px; background-color: #2563eb; color: #ffffff; text-decoration: none; font-weight: 700; border-radius: 8px; font-size: 16px; box-shadow: 0 4px 6px -1px rgba(37, 99, 235, 0.2); margin-right: 15px;">View Full Audit</a>
            <a href="${bookMeeting}" style="display: inline-block; padding: 14px 32px; background-color: #f8fafc; color: #1e293b; text-decoration: none; font-weight: 700; border-radius: 8px; font-size: 16px; border: 1px solid #e2e8f0;">Book a Strategy Call</a>
          </div>
          <p style="margin-bottom: 24px;">Have any questions? Give us a call at <strong>${supportPhone}</strong>.</p>
      `
    })
  }

  try {
    return await sendMail(mailOptions)
  } catch (error) {
    console.error('Error sending GMB Audit email:', error)
    return null
  }
}

/**
 * Sends the automated 30-day updated audit report email to the customer.
 */
/**
 * Emails an updated audit report. `options.periodDays` sets the cadence wording
 * (7 = weekly automatic report, 30 = the original monthly report).
 */
export async function sendPeriodicAuditEmail(email, name, auditReport, options = {}) {
  const periodDays = options.periodDays || 30
  const isWeekly = periodDays === 7
  const periodLabel = `${periodDays}-Day`
  const cadenceText = isWeekly ? 'every week' : `every ${periodDays} days`
  const settings = await getEmailSettings()
  const appName = settings.appName || 'Ringscale AI'
  const supportPhone = await getSupportPhone(email)
  const businessName = auditReport?.businessInfo?.name || options.businessName || 'Your Business'
  const projectId = auditReport?.projectId || options.projectId || ''

  const baseUrl = process.env.NEXTAUTH_URL || 'https://ringscale.ai'
  const publicAuditUrl = `${baseUrl}/public/audit/${projectId}`
  const dashboardAuditUrl = `${baseUrl}/dashboard/audit/${projectId}`
  const bookMeeting = 'https://calendly.com/ringscalemedia-info/ringscale-strategy-call'
  
  // Audit Metrics
  const optimizationScore = auditReport?.metrics?.optimizationScore || auditReport?.optimizationScore || 0
  const scoreDelta = options.scoreDelta || (isWeekly ? null : auditReport?.periodicReports?.day30?.scoreDelta) || null
  const isNegativeDelta = typeof scoreDelta === 'string' && scoreDelta.startsWith('-')
  const rating = auditReport?.businessInfo?.rating || 0
  const reviewCount = auditReport?.businessInfo?.reviewCount || 0
  const top3Coverage = auditReport?.metrics?.top3Coverage || 0
  const visibilityScore = auditReport?.metrics?.visibilityScore || 0
  const aiKeywords = auditReport?.keywords?.aiSuggested?.slice(0, 4) || []
  const topKeywords = auditReport?.keywords?.topRanked?.slice(0, 4) || []

  const scoreDeltaHtml = scoreDelta ? `
    <span style="display: inline-block; margin-left: 8px; font-size: 13px; font-weight: 700; color: ${isNegativeDelta ? '#dc2626' : '#16a34a'}; background-color: ${isNegativeDelta ? '#fee2e2' : '#dcfce7'}; padding: 2px 8px; border-radius: 9999px;">
      ${scoreDelta.startsWith('+') || scoreDelta.startsWith('-') ? scoreDelta : `+${scoreDelta}`} pts
    </span>
  ` : ''

  const mailOptions = {
    from: process.env.EMAIL_FROM || `"${appName}" <noreply@ringscale.ai>`,
    to: email,
    subject: `Your ${isWeekly ? 'Weekly' : periodLabel} Updated Audit Report is Ready 📈 - ${businessName}`,
    html: generateEmailLayout({
      appName,
      logoUrl: settings.logoUrl || 'https://ringscale.ai/logo.png',
      supportPhone,
      preheader: `Your automated ${isWeekly ? 'weekly' : `${periodDays}-day`} SEO performance & audit report for ${businessName}`,
      content: `
          <div style="background: linear-gradient(135deg, #1e3a8a 0%, #2563eb 100%); color: #ffffff; padding: 24px; border-radius: 12px; margin-bottom: 24px;">
            <span style="background-color: rgba(255,255,255,0.2); font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.05em; padding: 4px 10px; border-radius: 9999px;">
              🗓️ ${isWeekly ? 'Weekly Automated Audit Report' : `${periodLabel} Automated Milestone Report`}
            </span>
            <h2 style="color: #ffffff; margin: 12px 0 6px 0; font-size: 22px; font-weight: 800;">
              ${businessName}
            </h2>
            <p style="margin: 0; color: rgba(255,255,255,0.9); font-size: 14px; line-height: 1.5;">
              Here is your fresh ${isWeekly ? 'weekly' : `${periodDays}-day`} SEO audit update. We track your local ranking positions, review velocity, and competitor movements ${cadenceText} automatically.
            </p>
          </div>

          <p style="margin-bottom: 20px;">Hey ${name || 'there'},</p>
          <p style="margin-bottom: 24px; color: #475569;">
            ${isWeekly ? 'Another week has passed' : `${periodDays} days have passed`} since your last report. We've refreshed all Google Business Profile metrics and recalculated your optimization score. Here are your latest results:
          </p>

          <div style="background-color: #f8fafc; padding: 24px; border-radius: 12px; border: 1px solid #e2e8f0; margin-bottom: 28px;">
            <div style="display: flex; gap: 16px; margin-bottom: 20px; flex-wrap: wrap;">
              <div style="flex: 1; min-width: 130px; background-color: #ffffff; padding: 16px; border-radius: 10px; border: 1px solid #e2e8f0;">
                <p style="margin: 0; color: #64748b; font-size: 11px; text-transform: uppercase; font-weight: 700; letter-spacing: 0.05em;">Optimization Score</p>
                <p style="margin: 6px 0 0 0; color: #2563eb; font-size: 26px; font-weight: 800;">
                  ${optimizationScore}/100 ${scoreDeltaHtml}
                </p>
              </div>

              <div style="flex: 1; min-width: 130px; background-color: #ffffff; padding: 16px; border-radius: 10px; border: 1px solid #e2e8f0;">
                <p style="margin: 0; color: #64748b; font-size: 11px; text-transform: uppercase; font-weight: 700; letter-spacing: 0.05em;">Google Rating</p>
                <p style="margin: 6px 0 0 0; color: #1e293b; font-size: 20px; font-weight: 700;">
                  ⭐ ${rating} <span style="font-size: 14px; color: #64748b; font-weight: 500;">(${reviewCount} reviews)</span>
                </p>
              </div>
            </div>

            <div style="display: flex; gap: 16px; margin-bottom: 20px; flex-wrap: wrap;">
              <div style="flex: 1; min-width: 130px; background-color: #ffffff; padding: 16px; border-radius: 10px; border: 1px solid #e2e8f0;">
                <p style="margin: 0; color: #64748b; font-size: 11px; text-transform: uppercase; font-weight: 700; letter-spacing: 0.05em;">Top 3 Map Coverage</p>
                <p style="margin: 6px 0 0 0; color: #16a34a; font-size: 20px; font-weight: 800;">
                  ${top3Coverage}%
                </p>
              </div>

              <div style="flex: 1; min-width: 130px; background-color: #ffffff; padding: 16px; border-radius: 10px; border: 1px solid #e2e8f0;">
                <p style="margin: 0; color: #64748b; font-size: 11px; text-transform: uppercase; font-weight: 700; letter-spacing: 0.05em;">Visibility Score</p>
                <p style="margin: 6px 0 0 0; color: #0284c7; font-size: 20px; font-weight: 800;">
                  ${visibilityScore}%
                </p>
              </div>
            </div>

            ${aiKeywords.length > 0 ? `
              <div style="margin-bottom: 16px; padding-top: 12px; border-top: 1px solid #e2e8f0;">
                <p style="margin: 0 0 8px 0; color: #475569; font-size: 12px; text-transform: uppercase; font-weight: 700;">Top Growth Keywords This ${isWeekly ? 'Week' : 'Month'}</p>
                <ul style="margin: 0; padding-left: 20px; color: #334155; font-size: 14px; line-height: 1.6;">
                  ${aiKeywords.map(kw => `<li><strong>${kw}</strong></li>`).join('')}
                </ul>
              </div>
            ` : ''}
          </div>

          <p style="margin-bottom: 28px; color: #334155; font-size: 15px;">
            You can view your complete updated audit report online or download the official high-resolution PDF directly from your dashboard:
          </p>

          <div style="text-align: left; margin-bottom: 32px;">
            <a href="${publicAuditUrl}" style="display: inline-block; padding: 14px 28px; background-color: #2563eb; color: #ffffff; text-decoration: none; font-weight: 700; border-radius: 8px; font-size: 15px; box-shadow: 0 4px 6px -1px rgba(37, 99, 235, 0.2); margin-right: 12px; margin-bottom: 10px;">
              View Updated Audit Report &rarr;
            </a>
            <a href="${dashboardAuditUrl}" style="display: inline-block; padding: 14px 24px; background-color: #f1f5f9; color: #1e293b; text-decoration: none; font-weight: 700; border-radius: 8px; font-size: 15px; border: 1px solid #cbd5e1; margin-right: 12px; margin-bottom: 10px;">
              Download PDF in Dashboard
            </a>
            <a href="${bookMeeting}" style="display: inline-block; padding: 14px 24px; background-color: #ffffff; color: #2563eb; text-decoration: none; font-weight: 700; border-radius: 8px; font-size: 15px; border: 1px solid #2563eb; margin-bottom: 10px;">
              Book a Review Call
            </a>
          </div>

          <div style="background-color: #eff6ff; border-left: 4px solid #2563eb; padding: 14px 18px; border-radius: 4px; margin-bottom: 28px;">
            <p style="margin: 0; font-size: 13px; color: #1e40af; line-height: 1.5;">
              💡 <strong>Automatic ${isWeekly ? 'Weekly' : periodLabel} Delivery:</strong> This updated report is automatically generated and sent to you ${cadenceText}. You do not need to do anything manually!
            </p>
          </div>

          <p style="margin-bottom: 20px; font-size: 14px; color: #64748b;">
            Questions about your progress? Give us a call at <strong>${supportPhone}</strong>.
          </p>
      `
    })
  }

  try {
    return await sendMail(mailOptions)
  } catch (error) {
    console.error(`Error sending ${periodLabel} Updated Audit email:`, error)
    return null
  }
}

/** The original monthly (30-day) audit email. */
export async function send30DayUpdatedAuditEmail(email, name, auditReport, options = {}) {
  return sendPeriodicAuditEmail(email, name, auditReport, { ...options, periodDays: 30 })
}

/** The automatic weekly audit email. */
export async function sendWeeklyAuditEmail(email, name, auditReport, options = {}) {
  return sendPeriodicAuditEmail(email, name, auditReport, { ...options, periodDays: 7 })
}

