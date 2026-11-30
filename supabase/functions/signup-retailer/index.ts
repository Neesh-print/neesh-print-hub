import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { generateConfirmEmail } from '../_shared/retailer-emails.ts'
import { resolveEmailSiteUrl } from '../_shared/site-url.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

interface SignupRetailerRequest {
  firstName: string
  lastName: string
  email: string
  password: string
  storeName: string
  city: string
  state: string
  country: string
  website: string
  optInUpdates: boolean
  smsMarketing?: {
    smsMarketingOptIn?: boolean
    smsMarketingPhone?: string | null
    smsMarketingConsentText?: string | null
  } | null
  acceptedTermsAt?: string
  referralSource?: string
  referralDetail?: string
  firstTouch?: Record<string, unknown> | null
  redirectUrl?: string
}

// Mirrors the DB-side validate_retailer_application trigger
const EMAIL_REGEX = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/

const sha256Hex = async (input: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

// Undo a partially-created signup so a retry with the same email works.
// Deleting the public.users row cascades to profiles and retailers.
// deno-lint-ignore no-explicit-any
const rollbackSignup = async (admin: any, userId: string, applicationId: string) => {
  const steps: Array<[string, () => PromiseLike<unknown>]> = [
    ['users row', () => admin.from('users').delete().eq('id', userId)],
    ['application', () => admin.from('retailer_applications').delete().eq('id', applicationId)],
    ['auth user', () => admin.auth.admin.deleteUser(userId)],
  ]
  for (const [label, run] of steps) {
    try {
      await run()
    } catch (e) {
      console.error(`Rollback failed (${label}):`, e)
    }
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  if (req.method !== 'POST') {
    return new Response(
      JSON.stringify({ error: 'Method not allowed' }),
      { status: 405, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  try {
    const body: SignupRetailerRequest = await req.json()

    const firstName = (body.firstName ?? '').trim()
    const lastName = (body.lastName ?? '').trim()
    const email = (body.email ?? '').trim()
    const password = body.password ?? ''
    const storeName = (body.storeName ?? '').trim()
    const city = (body.city ?? '').trim()
    const state = (body.state ?? '').trim()
    const country = (body.country ?? '').trim()
    const website = (body.website ?? '').trim()
    const optInUpdates = Boolean(body.optInUpdates)
    // Attribution: the "How did you hear about Neesh?" answer plus the
    // first-touch cookie from src/lib/first-touch.ts. Both are optional and
    // size-capped since they come straight from the browser.
    const referralSource =
      typeof body.referralSource === 'string' ? body.referralSource.trim().slice(0, 40) || null : null
    const referralDetail =
      typeof body.referralDetail === 'string' ? body.referralDetail.trim().slice(0, 200) || null : null
    let firstTouch: Record<string, unknown> | null = null
    if (body.firstTouch && typeof body.firstTouch === 'object' && !Array.isArray(body.firstTouch)) {
      const serialized = JSON.stringify(body.firstTouch)
      if (serialized.length <= 2000) firstTouch = body.firstTouch
    }
    // The client asserts acceptance by sending a timestamp; we only take it as
    // a signal and stamp the record server-side, since client clocks lie.
    // Marketing SMS consent (src/lib/sms-consent.ts). Kept only with an E.164
    // number and the disclosure text that was shown, and stamped here.
    const sms = body.smsMarketing
    const smsPhone = typeof sms?.smsMarketingPhone === 'string' ? sms.smsMarketingPhone : ''
    const smsText = typeof sms?.smsMarketingConsentText === 'string' ? sms.smsMarketingConsentText.slice(0, 1000) : ''
    const smsMarketing =
      sms?.smsMarketingOptIn === true && /^\+[1-9]\d{7,14}$/.test(smsPhone) && smsText
        ? { optIn: true, phone: smsPhone, consentText: smsText }
        : null
    const termsAsserted =
      typeof body.acceptedTermsAt === 'string' && !isNaN(Date.parse(body.acceptedTermsAt))

    // Validate required fields, mirroring the DB validate_retailer_application trigger
    if (!firstName || !lastName || !email || !storeName || !city || !state || !country || !website) {
      return new Response(
        JSON.stringify({ error: 'All fields are required' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
    if (!EMAIL_REGEX.test(email) || email.length > 255) {
      return new Response(
        JSON.stringify({ error: 'Invalid email address' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
    if (password.length < 8 || password.length > 72) {
      return new Response(
        JSON.stringify({ error: 'Password must be between 8 and 72 characters' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
    const buyerName = `${firstName} ${lastName}`
    if (buyerName.length > 200 || storeName.length > 200) {
      return new Response(
        JSON.stringify({ error: 'Name or store name is too long' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
      {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
        },
      }
    )

    // Step 1: Create the auth user. Doing this first means a duplicate email
    // fails cleanly before any application row is written. email_confirm: true
    // lets the retailer sign in immediately regardless of the project's
    // "Confirm email" auth setting — first-order gating is handled by our own
    // email_verified_at column on retailers instead.
    const { data: authData, error: authUserError } = await supabaseAdmin.auth.admin.createUser({
      email: email,
      password: password,
      email_confirm: true,
      // handle_new_user reads the role from app_metadata, which only the
      // service role can set; user_metadata is writable by the user.
      app_metadata: { role: 'retailer' },
      user_metadata: {
        role: 'retailer',
        first_name: firstName,
        last_name: lastName,
      },
    })

    if (authUserError) {
      if (authUserError.message?.includes('already') || authUserError.status === 422) {
        return new Response(
          JSON.stringify({ error: 'account_exists' }),
          { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      console.error('Error creating auth user:', authUserError)
      return new Response(
        JSON.stringify({ error: `Failed to create account: ${authUserError.message}` }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const userId = authData.user.id
    console.log(`Created auth user with ID: ${userId}`)

    // Step 2: Insert the application row. The AFTER INSERT trigger/webhook on
    // retailer_applications notifies hi@neesh.art, so the team still hears
    // about every signup even though approval is automatic.
    const now = new Date().toISOString()
    const acceptedTermsAt = termsAsserted ? now : null
    const { data: applicationRow, error: insertError } = await supabaseAdmin
      .from('retailer_applications')
      .insert({
        accepted_terms_at: acceptedTermsAt,
        buyer_name: buyerName,
        buyer_email: email,
        shop_name: storeName,
        city: city,
        state: state,
        country: country,
        shop_url: website,
        additional_notes: JSON.stringify({
          optInUpdates,
          acceptedTermsAt,
          ...(smsMarketing
            ? {
                smsMarketingOptIn: true,
                smsMarketingPhone: smsMarketing.phone,
                smsMarketingConsentAt: now,
                smsMarketingConsentText: smsMarketing.consentText,
              }
            : { smsMarketingOptIn: false }),
          ...(referralSource ? { referralSource } : {}),
          ...(referralDetail ? { referralDetail } : {}),
          ...(firstTouch ? { firstTouch } : {}),
        }),
        status: 'approved',
        submitted_at: now,
        reviewed_at: now,
      })
      .select('id')
      .single()

    if (insertError) {
      console.error('Error inserting application:', insertError)
      // Roll back the auth user so the applicant can retry cleanly
      await supabaseAdmin.auth.admin.deleteUser(userId).catch((e) =>
        console.error('Failed to roll back auth user:', e)
      )
      return new Response(
        JSON.stringify({ error: `Failed to save application: ${insertError.message}` }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    console.log(`Inserted retailer application: ${applicationRow.id}`)

    // Step 3: Ensure user record exists.
    // usernames are UNIQUE, so the bare email prefix collides for shared
    // inboxes (hello@, info@, ...). Keep any username the row already has,
    // otherwise ask the DB for a free one based on the shop name — the same
    // suggest_username() the auth trigger uses ("cult-edit", "cult-edit-2").
    const { data: existingUserRow } = await supabaseAdmin
      .from('users')
      .select('username')
      .eq('id', userId)
      .maybeSingle()

    let username: string | null = existingUserRow?.username ?? null
    if (!username) {
      const { data: suggested, error: suggestError } = await supabaseAdmin
        .rpc('suggest_username', { p_name: storeName, p_email: email })
      username = !suggestError && suggested
        ? suggested
        : `${email.split('@')[0]}-${crypto.randomUUID().slice(0, 4)}`
    }

    const { error: userUpsertError } = await supabaseAdmin
      .from('users')
      .upsert({
        id: userId,
        email: email,
        username: username,
        role: 'retailer',
        password_hash: 'managed_by_supabase_auth',
      }, { onConflict: 'id' })

    if (userUpsertError) {
      console.error('Error upserting user record:', userUpsertError)
      // Roll back so the applicant can retry with the same email instead of
      // hitting account_exists with a half-built account.
      await rollbackSignup(supabaseAdmin, userId, applicationRow.id)
      return new Response(
        JSON.stringify({ error: `Failed to create user record: ${userUpsertError.message}` }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Step 4: Ensure profile exists
    const { error: profileUpsertError } = await supabaseAdmin
      .from('profiles')
      .upsert({
        user_id: userId,
        full_name: buyerName,
        has_set_password: true,
      }, { onConflict: 'user_id' })

    if (profileUpsertError) {
      console.error('Error upserting profile:', profileUpsertError)
      // Non-fatal — profile is not strictly required for login
    }

    // Step 5: Create the retailer record. The raw verification token only
    // ever leaves this function inside the confirmation email; the DB keeps
    // a SHA-256 hash so nobody can self-verify by reading their own row.
    const verificationToken = crypto.randomUUID()
    const verificationTokenHash = await sha256Hex(verificationToken)
    const { error: retailerUpsertError } = await supabaseAdmin
      .from('retailers')
      .upsert({
        user_id: userId,
        shop_name: storeName,
        shop_url: website,
        city: city,
        state: state,
        country: country,
        verified: true,
        verified_at: now,
        accepted_terms_at: acceptedTermsAt,
        email_verified_at: null,
        email_verification_token_hash: verificationTokenHash,
        email_verification_sent_at: now,
      }, { onConflict: 'user_id' })

    if (retailerUpsertError) {
      console.error('Error creating retailer record:', retailerUpsertError)
      await rollbackSignup(supabaseAdmin, userId, applicationRow.id)
      return new Response(
        JSON.stringify({ error: `Failed to create retailer record: ${retailerUpsertError.message}` }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    console.log(`Successfully signed up retailer: ${email}`)

    // Step 6: Send welcome email with the confirm-email link (non-fatal on
    // failure — the retailer can resend it from checkout).
    const siteUrl = resolveEmailSiteUrl(body.redirectUrl)
    try {
      const resendApiKey = Deno.env.get('RESEND_API_KEY')
      if (resendApiKey) {
        const html = generateConfirmEmail({
          firstName,
          shopName: storeName,
          verifyEmailUrl: `${siteUrl}/verify-email?token=${verificationToken}`,
          welcome: true,
        })

        const resendResponse = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${resendApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: 'Neesh <hi@neesh.art>',
            to: email,
            subject: 'Welcome to Neesh. Confirm your email to start ordering',
            reply_to: 'hi@neesh.art',
            html: html,
          }),
        })

        if (!resendResponse.ok) {
          const resendError = await resendResponse.json()
          console.error('Error sending welcome email:', resendError)
        } else {
          console.log('Welcome email sent successfully')
        }
      } else {
        console.error('RESEND_API_KEY not found, cannot send welcome email')
      }
    } catch (emailError) {
      console.error('Error sending welcome email:', emailError)
    }

    return new Response(
      JSON.stringify({ success: true }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )

  } catch (error) {
    console.error('Unexpected error:', error)
    return new Response(
      JSON.stringify({ error: (error as Error).message || 'Internal server error' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }
})
