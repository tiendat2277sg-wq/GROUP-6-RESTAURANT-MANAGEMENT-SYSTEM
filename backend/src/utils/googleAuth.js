export function googleLoginConfigured() {
  return !!process.env.GOOGLE_CLIENT_ID?.endsWith('.apps.googleusercontent.com');
}

function requireToken(token) {
  if (!googleLoginConfigured()) throw Object.assign(new Error('Google sign-in is not configured yet.'), { status: 503 });
  if (!token || typeof token !== 'string') throw Object.assign(new Error('Missing Google credential.'), { status: 400 });
}

export async function verifyGoogleAccessToken(accessToken) {
  requireToken(accessToken);
  let response;
  try {
    const info = await fetch("https://oauth2.googleapis.com/tokeninfo", {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/x-www-form-urlencoded" },
    });
    if (!info.ok) throw Object.assign(new Error("Invalid Google access token."), { status: 401 });
    const claims = await info.json();
    if (claims.aud !== process.env.GOOGLE_CLIENT_ID || (claims.azp && claims.azp !== process.env.GOOGLE_CLIENT_ID)) {
      throw Object.assign(new Error("Google token audience mismatch."), { status: 401 });
    }
    response = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  } catch (networkErr) {
    if (networkErr.status) throw networkErr;
    throw new Error("Could not reach Google servers. Check your internet connection.");
  }

  if (!response.ok) {
    throw Object.assign(new Error("Invalid or expired Google access token."), { status: 401 });
  }

  const data = await response.json();
  return normalizeGoogleProfile(data);
}

export async function verifyGoogleIdToken(credential) {
  requireToken(credential);
  let response;
  try {
    response = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`
    );
  } catch (networkErr) {
    throw new Error("Could not reach Google servers. Check your internet connection.");
  }

  if (!response.ok) {
    throw Object.assign(new Error("Invalid or expired Google credential."), { status: 401 });
  }

  const data = await response.json();

  // Security: validate token audience matches our app's client ID
  const expectedAud = process.env.GOOGLE_CLIENT_ID;
  if (expectedAud && data.aud !== expectedAud) {
    throw Object.assign(new Error("Google token audience mismatch. Token was not issued for this application."), { status: 401 });
  }

  return normalizeGoogleProfile({
    sub: data.sub,
    hd: data.hd,
    email: data.email,
    email_verified: data.email_verified,
    name: data.name,
    picture: data.picture,
    given_name: data.given_name,
    family_name: data.family_name,
  });
}

function normalizeGoogleProfile(data) {
  if (!data.sub || !data.email || ![true, "true"].includes(data.email_verified)) {
    throw Object.assign(new Error("A verified Google email is required."), { status: 401 });
  }
  if (!/@gmail\.com$/i.test(data.email) && !data.hd) {
    throw Object.assign(new Error("Use a Gmail or Google Workspace account for Google sign-in."), { status: 401 });
  }
  return {
    sub: data.sub,
    email: String(data.email || "").trim().toLowerCase(),
    emailVerified: data.email_verified === true || data.email_verified === "true",
    fullName: data.name || [data.given_name, data.family_name].filter(Boolean).join(" ").trim(),
    picture: data.picture || null,
    phoneNumber: data.phoneNumber || data.phone_number || null,
  };
}
