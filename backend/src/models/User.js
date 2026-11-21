import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';

const BCRYPT_COST = 12;

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true, maxlength: 254 },
    // null for accounts made with "Continue with Google" until the user sets a password (Settings / Forgot password)
    passwordHash: { type: String, default: null, select: false },
    passwordSet: { type: Boolean, default: true }, // false = Google-only (passwordHash is select: false, so this says it)
    // Google account id (the id_token "sub"). Only the id — no Google token is ever stored for sign-in.
    googleId: { type: String, default: undefined },
    profileCompleted: { type: Boolean, default: false },
    lastLoginAt: { type: Date },
    resetTokenHash: { type: String, select: false, index: { sparse: true } },
    resetTokenExpires: { type: Date, select: false },
  },
  {
    timestamps: true,
    toJSON: {
      // belt and braces: secrets never leave the server even if a doc is serialised by mistake
      transform(_doc, ret) {
        delete ret.passwordHash;
        delete ret.resetTokenHash;
        delete ret.resetTokenExpires;
        return ret;
      },
    },
  }
);

userSchema.index({ googleId: 1 }, { unique: true, partialFilterExpression: { googleId: { $type: 'string' } } });

userSchema.methods.setPassword = async function setPassword(plain) {
  this.passwordHash = await bcrypt.hash(plain, BCRYPT_COST);
  this.passwordSet = true;
};

/** Needs the document loaded with .select('+passwordHash') */
userSchema.methods.checkPassword = function checkPassword(plain) {
  if (!this.passwordHash) return Promise.resolve(false);
  return bcrypt.compare(String(plain ?? ''), this.passwordHash);
};

userSchema.methods.toPublic = function toPublic() {
  return {
    id: this.id,
    name: this.name,
    email: this.email,
    profileCompleted: this.profileCompleted,
    hasPassword: this.passwordSet !== false, // false → Settings shows "Set a password" (no current password)
    google: Boolean(this.googleId), // signs in with Google too
    createdAt: this.createdAt,
  };
};

// A real bcrypt hash to compare against when the email doesn't exist, so "unknown email" and
// "wrong password" take the same time (no account enumeration through response timing).
export const DUMMY_HASH = bcrypt.hashSync('dummy-password-for-timing', BCRYPT_COST);

export const User = mongoose.model('User', userSchema);
