module.exports = ({ config }) => {
  const environment = process.env.MAIS_APNS_ENVIRONMENT
  if (!environment) return config
  if (environment !== 'development' && environment !== 'production') {
    throw new Error('MAIS_APNS_ENVIRONMENT must be development or production')
  }
  return {
    ...config,
    ios: {
      ...config.ios,
      entitlements: { ...config.ios?.entitlements, 'aps-environment': environment },
      infoPlist: { ...config.ios?.infoPlist, MaisAPNSEnvironment: environment },
    },
  }
}
