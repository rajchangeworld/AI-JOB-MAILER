import mongoose from 'mongoose';

const projectSchema = new mongoose.Schema(
  {
    name: { type: String, trim: true, maxlength: 80, required: true },
    description: { type: String, trim: true, maxlength: 300, default: '' },
  },
  { _id: false }
);

const profileSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    fullName: { type: String, trim: true, maxlength: 80, default: '' },
    senderEmail: { type: String, trim: true, lowercase: true, maxlength: 254, default: '' },
    phone: { type: String, trim: true, maxlength: 30, default: '' },
    portfolio: { type: String, trim: true, maxlength: 300, default: '' },
    github: { type: String, trim: true, maxlength: 300, default: '' },
    linkedin: { type: String, trim: true, maxlength: 300, default: '' },
    summary: { type: String, trim: true, maxlength: 1500, default: '' },
    skills: { type: [String], default: [] },
    projects: { type: [projectSchema], default: [] },
    dailyLimit: { type: Number, default: 400, min: 1, max: 500 },
    gapMinutes: { type: Number, default: 3, min: 1, max: 30 },
    // opt-in: put senderEmail in Reply-To when it differs from SMTP_USER. Off by default, because replies then go
    // to senderEmail — an inbox the Replies feature never reads
    replyToProfileEmail: { type: Boolean, default: false },
    resume: {
      originalName: String,
      fileName: String, // name on disk — never sent to clients
      size: Number,
      uploadedAt: Date,
    },
  },
  { timestamps: true }
);

profileSchema.methods.toPublic = function toPublic() {
  return {
    fullName: this.fullName,
    senderEmail: this.senderEmail,
    phone: this.phone,
    portfolio: this.portfolio,
    github: this.github,
    linkedin: this.linkedin,
    summary: this.summary,
    skills: [...this.skills],
    projects: this.projects.map((p) => ({ name: p.name, description: p.description })),
    dailyLimit: this.dailyLimit,
    gapMinutes: this.gapMinutes,
    replyToProfileEmail: Boolean(this.replyToProfileEmail),
    resumeName: this.resume?.originalName || null,
    resumeSize: this.resume?.size ?? null,
    resumeUploadedAt: this.resume?.uploadedAt || null,
    updatedAt: this.updatedAt,
  };
};

export const Profile = mongoose.model('Profile', profileSchema);
