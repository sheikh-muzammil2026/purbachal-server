const { v2: cloudinary } = require("cloudinary");

function getCloudinaryCredentials() {
  return {
    cloud_name: String(process.env.CLOUDINARY_CLOUD_NAME || "").trim(),
    api_key: String(process.env.CLOUDINARY_API_KEY || "").trim(),
    api_secret: String(process.env.CLOUDINARY_API_SECRET || "").trim(),
  };
}

function configureCloudinary() {
  const creds = getCloudinaryCredentials();
  if (creds.cloud_name && creds.api_key && creds.api_secret) {
    cloudinary.config({
      cloud_name: creds.cloud_name,
      api_key: creds.api_key,
      api_secret: creds.api_secret,
      secure: true,
    });
  }
  return cloudinary;
}

function isCloudinaryConfigured() {
  const creds = getCloudinaryCredentials();
  return Boolean(creds.cloud_name && creds.api_key && creds.api_secret);
}

// Initialize on module load when env vars are already populated
configureCloudinary();

module.exports = {
  cloudinary,
  configureCloudinary,
  isCloudinaryConfigured,
};
